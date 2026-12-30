//! Optional first-party relay access. The current build has no paid hosts.
//! An injected native provider must verify purchases on the service and request
//! a short-lived relay credential for this device. Never trust a UI/QR plan flag.
use super::*;
use iroh::{RelayConfig, RelayMap};
use std::time::SystemTime;

#[allow(dead_code)] // Both products are reserved for the future service.
pub(super) enum Entitlement {
    Subscription { valid_until: SystemTime },
    Lifetime,
}

// Intentionally neither Serialize nor Debug. A lifetime purchase still uses
// expiring credentials. The relay must enforce expiry and revocation itself.
pub(super) struct RelayGrant {
    pub endpoint: EndpointId,
    pub origin: RelayUrl,
    pub entitlement: Entitlement,
    pub token: String,
    pub expires_at: SystemTime,
}

pub(super) trait RelayAccess: Send + Sync {
    // Match exact service-owned origins from trusted native configuration.
    // User-supplied origins must never receive a WeTerm capability.
    fn manages(&self, url: &RelayUrl) -> bool;
    fn grant(&self, id: EndpointId, url: &RelayUrl) -> Result<RelayGrant, String>;
}

pub(super) fn custom_relays(
    provider: Option<&dyn RelayAccess>,
    id: EndpointId,
    urls: &[RelayUrl],
) -> Result<RelayMode, String> {
    let mut configs = Vec::new();
    for url in urls {
        let mut config = RelayConfig::from(url.clone());
        if let Some(provider) = provider.filter(|p| p.manages(url)) {
            const DENIED: &str = "中继服务授权不可用，请更新授权后重试。";
            let grant = provider.grant(id, url).map_err(|_| DENIED)?;
            let now = SystemTime::now();
            let valid = match grant.entitlement {
                Entitlement::Subscription { valid_until } => valid_until >= grant.expires_at,
                Entitlement::Lifetime => true,
            };
            if !valid
                || grant.endpoint != id
                || &grant.origin != url
                || grant.expires_at <= now
                || grant.token.trim().is_empty()
            {
                return Err(DENIED.into());
            }
            config = config.with_auth_token(grant.token);
        }
        configs.push(config);
    }
    Ok(RelayMode::Custom(RelayMap::from_iter(configs)))
}

#[cfg(test)]
mod tests {
    use super::*;

    enum Fixture {
        Subscription,
        Lifetime,
        Expired,
        OtherEndpoint,
        OtherOrigin,
        ExpiredToken,
        Error,
    }

    impl RelayAccess for Fixture {
        fn manages(&self, url: &RelayUrl) -> bool {
            url.as_str() == "https://managed.example.test/"
        }

        fn grant(&self, id: EndpointId, url: &RelayUrl) -> Result<RelayGrant, String> {
            assert!(self.manages(url));
            let now = SystemTime::now();
            let later = now + Duration::from_secs(60);
            let entitlement = match self {
                Self::Error => return Err("private provider error".into()),
                Self::Subscription => Entitlement::Subscription { valid_until: later },
                Self::Expired => Entitlement::Subscription { valid_until: now },
                _ => Entitlement::Lifetime,
            };
            Ok(RelayGrant {
                endpoint: if matches!(self, Self::OtherEndpoint) {
                    SecretKey::generate().public()
                } else {
                    id
                },
                origin: if matches!(self, Self::OtherOrigin) {
                    "https://other.example.test/".parse().unwrap()
                } else {
                    url.clone()
                },
                entitlement,
                expires_at: if matches!(self, Self::ExpiredToken) {
                    now
                } else {
                    later
                },
                token: "test-only-capability".into(),
            })
        }
    }

    #[test]
    fn purchase_credentials_are_bound_to_one_endpoint_and_origin() {
        let urls = [
            parse_relay("https://managed.example.test").unwrap(),
            parse_relay("https://self.example.test").unwrap(),
        ];
        let id = SecretKey::generate().public();
        for plan in [Fixture::Subscription, Fixture::Lifetime] {
            let mode = custom_relays(Some(&plan), id, &urls).unwrap();
            let map = mode.relay_map();
            assert_eq!(
                map.get(&urls[0]).unwrap().auth_token.as_deref(),
                Some("test-only-capability")
            );
            assert!(map.get(&urls[1]).unwrap().auth_token.is_none());
        }
        let free = custom_relays(None, id, &urls).unwrap().relay_map();
        assert!(free
            .relays::<Vec<_>>()
            .iter()
            .all(|r| r.auth_token.is_none()));
        for invalid in [
            Fixture::Expired,
            Fixture::OtherEndpoint,
            Fixture::OtherOrigin,
            Fixture::ExpiredToken,
            Fixture::Error,
        ] {
            let msg = custom_relays(Some(&invalid), id, &urls).unwrap_err();
            assert!(!msg.contains("private"));
            assert!(!msg.contains("test-only-capability"));
        }
    }
}
