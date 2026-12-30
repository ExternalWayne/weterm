//! The pairing pins a maximum network policy. The phone may independently
//! tighten it to IP only. A direct endpoint has no relay transport at all.
use super::*;
use iroh::endpoint::Connection;
#[cfg(any(target_os = "ios", test))]
use iroh::{EndpointAddr, TransportAddr};

const MAX_RELAYS: usize = 3;
const MAX_ADDRESSES: usize = 8;
pub(super) const DIRECT_UNAVAILABLE: &str =
    "无法直连 Mac。请检查两端网络和 Mac 地址，或切换到允许中继的连接模式。";

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum LinkMode {
    #[default]
    Smart,
    Direct,
    Custom,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Profile {
    pub mode: LinkMode,
    // A home relay hint for smart, no URLs for direct, a closed set for custom.
    pub relays: Vec<RelayUrl>,
    // Only Mac QUIC sockets. Never SSH destinations or credentials.
    pub addresses: Vec<SocketAddr>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LegacyRelay {
    public: bool,
    url: String,
}

pub(super) fn read_profile<'de, D: serde::Deserializer<'de>>(de: D) -> Result<Profile, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Stored {
        Current(Profile),
        Legacy(LegacyRelay),
    }
    match Stored::deserialize(de)? {
        Stored::Current(profile) => Ok(profile),
        Stored::Legacy(old) => {
            Profile::legacy(old.public, &old.url).map_err(serde::de::Error::custom)
        }
    }
}

fn usable_hint(addr: &SocketAddr) -> bool {
    let ip = addr.ip().to_canonical();
    valid_destination(*addr)
        && (cfg!(test) || !ip.is_loopback())
        && !matches!(ip, IpAddr::V6(ip) if ip.is_unicast_link_local())
}

impl Profile {
    pub fn legacy(public: bool, url: &str) -> Result<Self, String> {
        Ok(Self {
            mode: if public {
                LinkMode::Smart
            } else {
                LinkMode::Custom
            },
            relays: vec![parse_relay(url)?],
            addresses: Vec::new(),
        })
    }

    #[cfg(target_os = "macos")]
    pub fn new(mode: LinkMode, urls: &str) -> Result<Self, String> {
        let mut relays = Vec::new();
        for raw in urls.lines().map(str::trim).filter(|s| !s.is_empty()) {
            if mode != LinkMode::Custom {
                return Err("只有自定义中继模式可以设置中继地址。".into());
            }
            let url = parse_relay(raw)?;
            if !relays.contains(&url) {
                relays.push(url);
            }
            if relays.len() > MAX_RELAYS {
                return Err("最多可填写 3 个中继地址。".into());
            }
        }
        let profile = Self {
            mode,
            relays,
            addresses: Vec::new(),
        };
        profile.validate_relays()?;
        Ok(profile)
    }

    fn validate_relays(&self) -> Result<(), String> {
        if self.relays.len() > MAX_RELAYS
            || self.relays.iter().map(|r| r.as_str().len()).sum::<usize>() > 384
        {
            return Err("中继地址过长，请缩短或减少地址。".into());
        }
        for (idx, url) in self.relays.iter().enumerate() {
            parse_relay(url.as_str())?;
            if self.relays[..idx].contains(url) {
                return Err(INVALID_CODE.into());
            }
        }
        match self.mode {
            LinkMode::Smart => {
                if self.relays.len() > 1
                    || self
                        .relays
                        .iter()
                        .any(|r| !RelayMode::Default.relay_map().contains(r))
                {
                    return Err(INVALID_CODE.into());
                }
            }
            LinkMode::Direct if !self.relays.is_empty() => return Err(INVALID_CODE.into()),
            LinkMode::Custom if self.relays.is_empty() => {
                return Err("请填写自有 iroh 中继的 HTTPS 地址。".into());
            }
            _ => {}
        }
        Ok(())
    }

    pub fn validate(&self) -> Result<(), String> {
        self.validate_relays()?;
        if (self.addresses.is_empty() && self.relays.is_empty())
            || self.addresses.len() > MAX_ADDRESSES
            || self.addresses.iter().any(|addr| !usable_hint(addr))
        {
            return Err(INVALID_CODE.into());
        }
        Ok(())
    }

    #[cfg(target_os = "macos")]
    pub async fn advertise(&mut self, endpoint: &Endpoint) -> Result<(), String> {
        #[cfg(test)]
        if endpoint
            .bound_sockets()
            .iter()
            .any(|a| a.ip().is_loopback())
        {
            self.addresses = endpoint.bound_sockets();
            return self.validate();
        }
        if self.mode != LinkMode::Direct {
            // A reachable Mac must remain pairable even if its relay is down.
            let _ = tokio::time::timeout(Duration::from_secs(4), endpoint.online()).await;
            let current = endpoint.addr().relay_urls().next().cloned();
            if self.mode == LinkMode::Smart {
                self.relays = current.into_iter().collect();
            } else if current.is_none() && endpoint.bound_sockets().is_empty() {
                return Err("无法连接指定中继，请检查地址和网络。".into());
            }
        }
        // With relays disabled, waiting for Endpoint::online would never
        // resolve. Local interface enumeration can still take a few ticks.
        for _ in 0..40 {
            let bound = endpoint.bound_sockets();
            let mut hints: Vec<_> = endpoint
                .addr()
                .ip_addrs()
                .copied()
                .filter(usable_hint)
                .filter(|a| {
                    bound
                        .iter()
                        .any(|b| b.is_ipv4() == a.is_ipv4() && b.port() == a.port())
                })
                .collect();
            // Include both families even on hosts with many VPN interfaces.
            hints.sort_by_key(|a| a.is_ipv6());
            let v6 = hints.split_off(hints.partition_point(|a| a.is_ipv4()));
            self.addresses.clear();
            for i in 0..MAX_ADDRESSES {
                self.addresses.extend(hints.get(i).copied());
                self.addresses.extend(v6.get(i).copied());
            }
            self.addresses.truncate(MAX_ADDRESSES);
            if !self.addresses.is_empty() || bound.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        if self.mode == LinkMode::Direct && self.addresses.is_empty() {
            return Err("未找到 Mac 的直连地址，请检查网络接口。".into());
        }
        if self.addresses.is_empty() && self.relays.is_empty() {
            return Err("没有直连地址或可用中继，请检查网络。".into());
        }
        self.validate()
    }

    #[cfg(any(target_os = "ios", test))]
    pub fn peer_addr(&self, peer: EndpointId, direct_only: bool) -> Result<EndpointAddr, String> {
        self.validate()?;
        let addr = EndpointAddr::new(peer)
            .with_addrs(self.addresses.iter().copied().map(TransportAddr::Ip));
        if direct_only || self.mode == LinkMode::Direct {
            if self.addresses.is_empty() {
                return Err(DIRECT_UNAVAILABLE.into());
            }
            return Ok(addr);
        }
        Ok(addr.with_addrs(self.relays.iter().cloned().map(TransportAddr::Relay)))
    }

    // Only learn the actual selected IP of an authenticated peer. Keep
    // other interface hints so travel between networks does not lose them.
    #[cfg(any(target_os = "ios", test))]
    pub fn learn_direct(&mut self, conn: &Connection) -> bool {
        let paths = conn.paths();
        let Some(path) = paths.iter().find(|p| p.is_selected()) else {
            return false;
        };
        let TransportAddr::Ip(addr) = path.remote_addr() else {
            return false;
        };
        if self.addresses.is_empty() || !usable_hint(addr) || self.addresses.contains(addr) {
            return false;
        }
        self.addresses.retain(|old| old.ip() != addr.ip());
        self.addresses.insert(0, *addr);
        self.addresses.truncate(MAX_ADDRESSES);
        true
    }

    pub fn custom_urls(&self) -> Vec<String> {
        if self.mode == LinkMode::Custom {
            self.relays.iter().map(ToString::to_string).collect()
        } else {
            Vec::new()
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Transport {
    Direct,
    Relay,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathStatus {
    pub transport: Transport,
    pub rtt_ms: Option<u64>,
}

impl PathStatus {
    pub fn selected(conn: &Connection) -> Option<Self> {
        if conn.close_reason().is_some() {
            return None;
        }
        // Both paths can be open. The first one (often the relay used for
        // rendezvous) is not necessarily the one carrying the SSH bytes.
        let paths = conn.paths();
        let path = paths.iter().find(|p| p.is_selected())?;
        let transport = if path.is_ip() {
            Transport::Direct
        } else if path.is_relay() {
            Transport::Relay
        } else {
            return None;
        };
        let rtt_ms = conn
            .rtt(path.id())
            .filter(|rtt| !rtt.is_zero())
            .map(|rtt| rtt.as_millis().min(u64::MAX as u128) as u64);
        Some(Self { transport, rtt_ms })
    }
}
