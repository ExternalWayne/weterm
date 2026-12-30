//! The Mac authorizes a paired endpoint and the exact saved IP:port for every
//! SSH stream. Only addresses cross the link. SSH and its trust decision stay
//! on the phone, including for SFTP and the auxiliary command session.
#[cfg(target_os = "macos")]
pub mod host;
#[cfg(any(target_os = "ios", all(target_os = "macos", test)))]
pub mod phone;

mod network;
mod relay_access;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use iroh::{endpoint::presets, Endpoint, EndpointId, RelayMode, RelayUrl, SecretKey};
use network::{LinkMode, PathStatus, Profile};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

const ALPN: &[u8] = b"weterm/desktop-link/1";
const CONTROL_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_FRAME: usize = 256 * 1024;
const CODE_PREFIX: &str = "WT2.";
const MAX_TICKET_BYTES: usize = 675;
const TOKEN_BYTES: usize = 24;
const INVALID_CODE: &str = "配对码无效，请重新扫描 Mac 设置中的二维码。";

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    host: IpAddr,
    port: u16,
    available: Option<bool>,
}

#[cfg(any(target_os = "ios", test))]
impl Target {
    fn address(&self) -> SocketAddr {
        SocketAddr::new(self.host, self.port)
    }
}

fn valid_destination(address: SocketAddr) -> bool {
    let ip = address.ip().to_canonical();
    address.port() != 0
        && !ip.is_unspecified()
        && !ip.is_multicast()
        && !matches!(ip, IpAddr::V4(ip) if ip.is_broadcast())
        && !matches!(address, SocketAddr::V6(ip) if ip.scope_id() != 0 || ip.flowinfo() != 0)
}

#[derive(Serialize, Deserialize)]
enum Request {
    Pair([u8; TOKEN_BYTES]),
    List { refresh: bool },
    Open(SocketAddr),
}

#[derive(Serialize, Deserialize)]
enum Reply {
    Paired,
    Targets(Vec<Target>),
    Opened,
    Denied,
    Unavailable,
}

// Every request occupies its own QUIC stream. Only Opened may be followed by
// raw bytes. A bounded frame prevents an unknown peer from growing allocations.
async fn send_frame<W: AsyncWrite + Unpin, T: Serialize>(
    writer: &mut W,
    value: &T,
) -> Result<(), String> {
    let bytes = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    if bytes.len() > MAX_FRAME {
        return Err("电脑连接列表过大。".into());
    }
    writer
        .write_u32(bytes.len() as u32)
        .await
        .map_err(|e| e.to_string())?;
    writer.write_all(&bytes).await.map_err(|e| e.to_string())
}

async fn read_frame<R: AsyncRead + Unpin, T: DeserializeOwned>(
    reader: &mut R,
) -> Result<T, String> {
    let len = reader.read_u32().await.map_err(|e| e.to_string())? as usize;
    if len > MAX_FRAME {
        return Err("电脑连接消息过大。".into());
    }
    let mut bytes = vec![0; len];
    reader
        .read_exact(&mut bytes)
        .await
        .map_err(|e| e.to_string())?;
    serde_json::from_slice(&bytes).map_err(|_| "无法识别电脑连接消息。".into())
}

async fn pipe<S: AsyncRead + AsyncWrite + Unpin>(
    socket: S,
    mut send: iroh::endpoint::SendStream,
    mut recv: iroh::endpoint::RecvStream,
) {
    let (mut reader, mut writer) = tokio::io::split(socket);
    // Either direction closing terminates the entire SSH transport. In
    // particular, dropping libssh2 must promptly close the remote TCP socket.
    tokio::select! {
        _ = tokio::io::copy(&mut reader, &mut send) => {},
        _ = tokio::io::copy(&mut recv, &mut writer) => {},
    }
    let _ = send.finish();
}

fn parse_relay(raw: &str) -> Result<RelayUrl, String> {
    const BAD: &str = "请填写 HTTPS 中继地址，不含账号、路径、参数或片段。";
    let url = raw.parse::<RelayUrl>().map_err(|_| BAD)?;
    if raw.len() > 384
        || raw.contains(['\\', '\r', '\n', '\t', ' '])
        || raw
            .split_once("://")
            .is_none_or(|(_, rest)| rest.trim_end_matches('/').contains(['/', '@']))
        || url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
        || url.port() == Some(0)
    {
        return Err(BAD.into());
    }
    Ok(url)
}

// WT2 includes Mac QUIC candidates, never its SSH catalog or a relay credential.
// WT1 codes and v1 saved pairings continue to work without a forced re-pair.
struct Ticket {
    desktop: EndpointId,
    token: [u8; TOKEN_BYTES],
    profile: Profile,
}

impl Ticket {
    #[cfg(target_os = "macos")]
    fn encode(&self) -> Result<String, String> {
        self.profile.validate()?;
        let mut bytes = Vec::new();
        bytes.extend_from_slice(self.desktop.as_bytes());
        bytes.extend_from_slice(&self.token);
        let mut profile = self.profile.clone();
        loop {
            bytes.truncate(32 + TOKEN_BYTES);
            serde_json::to_writer(&mut bytes, &profile).map_err(|_| INVALID_CODE)?;
            if bytes.len() <= MAX_TICKET_BYTES {
                return Ok(format!("{CODE_PREFIX}{}", URL_SAFE_NO_PAD.encode(bytes)));
            }
            // Cap QR density on Macs with many network interfaces. Keep at
            // least one candidate for each address family whenever possible.
            if profile.addresses.len() <= 2 {
                return Err("配对码过长，请缩短中继地址。".into());
            }
            profile.addresses.pop();
        }
    }

    #[cfg(any(target_os = "ios", test))]
    fn decode(code: &str) -> Result<Self, String> {
        let code = code.trim();
        let raw = code
            .strip_prefix(CODE_PREFIX)
            .or_else(|| code.strip_prefix("WT1."))
            .ok_or(INVALID_CODE)?;
        if raw.len() > MAX_TICKET_BYTES * 4 / 3 {
            return Err(INVALID_CODE.into());
        }
        let bytes = URL_SAFE_NO_PAD.decode(raw).map_err(|_| INVALID_CODE)?;
        let end = 32 + TOKEN_BYTES;
        if bytes.len() <= end + 1 {
            return Err(INVALID_CODE.into());
        }
        let desktop = EndpointId::from_bytes(bytes[..32].try_into().map_err(|_| INVALID_CODE)?)
            .map_err(|_| INVALID_CODE)?;
        let token = bytes[32..end].try_into().map_err(|_| INVALID_CODE)?;
        let profile = if code.starts_with(CODE_PREFIX) {
            serde_json::from_slice::<Profile>(&bytes[end..]).map_err(|_| INVALID_CODE)?
        } else {
            if bytes[end] > 1 {
                return Err(INVALID_CODE.into());
            }
            let url = std::str::from_utf8(&bytes[end + 1..]).map_err(|_| INVALID_CODE)?;
            Profile::legacy(bytes[end] == 1, url)?
        };
        profile.validate()?;
        Ok(Self {
            desktop,
            token,
            profile,
        })
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Pairing {
    identity: EndpointId,
    peer: EndpointId,
    #[serde(alias = "relay", deserialize_with = "network::read_profile")]
    profile: Profile,
    #[serde(default)]
    direct_only: bool,
    enabled: bool,
    #[serde(default)]
    targets: Vec<Target>,
}

#[cfg(test)]
#[derive(Default, PartialEq)]
enum TestNetwork {
    #[default]
    Loopback,
    RelayOnly,
    #[cfg(target_os = "macos")]
    Native,
}

#[derive(Default)]
pub struct Store {
    relay_access: Option<std::sync::Arc<dyn relay_access::RelayAccess>>,
    #[cfg(test)]
    dir: PathBuf,
    #[cfg(test)]
    key: std::sync::Mutex<Option<SecretKey>>,
    #[cfg(test)]
    network: TestNetwork,
}

#[cfg(not(test))]
const KEY_SERVICE: &str = "com.weterm.desktop-link.v1";

impl Store {
    fn dir(&self) -> Result<PathBuf, String> {
        #[cfg(not(test))]
        {
            crate::data_dir()
        }
        #[cfg(test)]
        {
            assert!(
                self.dir.is_absolute(),
                "tests must use an isolated directory"
            );
            Ok(self.dir.clone())
        }
    }

    fn path(&self) -> Result<PathBuf, String> {
        Ok(self.dir()?.join("desktop-link.json"))
    }

    fn load(&self) -> Result<Option<Pairing>, String> {
        match std::fs::read(self.path()?) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.to_string()),
            Ok(bytes) => {
                let record: Pairing = serde_json::from_slice(&bytes)
                    .map_err(|_| "配对记录损坏，请解除配对后重新扫码。")?;
                record.profile.validate()?;
                if record.direct_only && record.profile.addresses.is_empty() {
                    return Err(network::DIRECT_UNAVAILABLE.into());
                }
                Ok(Some(record))
            }
        }
    }

    fn save(&self, record: &Pairing) -> Result<(), String> {
        let bytes = serde_json::to_vec(record).map_err(|e| e.to_string())?;
        crate::file_ops::atomic_write(&self.path()?, &bytes)
    }

    fn forget(&self) -> Result<(), String> {
        let identity = self.load().ok().flatten().map(|p| p.identity);
        match std::fs::remove_file(self.path()?) {
            Ok(()) => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.to_string()),
        }
        if let Some(id) = identity {
            self.delete_key(id)?;
        }
        Ok(())
    }

    fn delete_key(&self, _id: EndpointId) -> Result<(), String> {
        #[cfg(not(test))]
        {
            crate::ios_keychain::delete(KEY_SERVICE, &_id.to_string())
        }
        #[cfg(test)]
        {
            *self.key.lock().unwrap() = None;
            Ok(())
        }
    }

    // A QR preview alone must not persist anything. Each pairing has its
    // own account, so a second data profile cannot replace its identity.
    fn create(&self, record: &Pairing, key: &SecretKey) -> Result<(), String> {
        if record.identity != key.public() {
            return Err("配对设备编号不匹配。".into());
        }
        #[cfg(not(test))]
        crate::ios_keychain::save(
            KEY_SERVICE,
            &record.identity.to_string(),
            &URL_SAFE_NO_PAD.encode(key.to_bytes()),
        )?;
        #[cfg(test)]
        {
            *self.key.lock().unwrap() = Some(key.clone());
        }
        if let Err(error) = self.save(record) {
            let _ = self.delete_key(record.identity);
            return Err(error);
        }
        Ok(())
    }

    fn key(&self, expected: EndpointId) -> Result<SecretKey, String> {
        let bad = "无法读取本机配对密钥，请解除配对后重新扫码。";
        #[cfg(not(test))]
        let key = {
            let secret = crate::ios_keychain::get(KEY_SERVICE, &expected.to_string())?;
            let bytes: [u8; 32] = URL_SAFE_NO_PAD
                .decode(secret)
                .map_err(|_| bad)?
                .try_into()
                .map_err(|_| bad)?;
            SecretKey::from_bytes(&bytes)
        };
        #[cfg(test)]
        let key = self.key.lock().unwrap().clone().ok_or(bad)?;
        if key.public() != expected {
            return Err(bad.into());
        }
        Ok(key)
    }

    async fn bind(
        &self,
        key: SecretKey,
        profile: &Profile,
        host: bool,
        direct_only: bool,
    ) -> Result<Endpoint, String> {
        let direct = direct_only || profile.mode == LinkMode::Direct;
        let mut pin_ports = host && !profile.addresses.is_empty();
        let mut retry_ms = 20;
        loop {
            let builder = self.endpoint_builder(&key, profile, host, direct, pin_ports)?;
            match builder.bind().await {
                Ok(endpoint) => return Ok(endpoint),
                // close().await drains QUIC, but iroh keeps the UDP socket
                // until the last accept/stream task drops its Endpoint.
                // Wait at most 620 ms before treating a port as occupied.
                Err(iroh::endpoint::BindError::Sockets { source, .. })
                    if pin_ports
                        && source.kind() == std::io::ErrorKind::AddrInUse
                        && retry_ms <= 320 =>
                {
                    tokio::time::sleep(Duration::from_millis(retry_ms)).await;
                    retry_ms *= 2;
                }
                // Only relay-capable profiles can announce a different port.
                Err(_) if pin_ports && !direct => pin_ports = false,
                Err(error) if pin_ports => {
                    return Err(format!("无法恢复直连端口，请稍后重试或重新配对。{error}"))
                }
                Err(error) => return Err(format!("无法启动电脑连接：{error}")),
            }
        }
    }

    fn endpoint_builder(
        &self,
        key: &SecretKey,
        profile: &Profile,
        host: bool,
        direct: bool,
        pin_ports: bool,
    ) -> Result<iroh::endpoint::Builder, String> {
        let id = key.public();
        let mut builder = Endpoint::builder(presets::Minimal).secret_key(key.clone());
        if host {
            builder = builder.alpns(vec![ALPN.to_vec()]);
        }
        if direct {
            // A path-change listener alone is too late to prevent migration.
            // No relay transport or public address lookup is installed here.
            builder = builder.relay_mode(RelayMode::Disabled);
        } else if profile.mode == LinkMode::Custom {
            builder = builder.relay_mode(relay_access::custom_relays(
                self.relay_access.as_deref(),
                id,
                &profile.relays,
            )?);
        } else {
            builder = builder.relay_mode(RelayMode::Default);
            if host {
                builder = builder.address_lookup(iroh::address_lookup::PkarrPublisher::n0_dns());
            } else {
                builder = builder.address_lookup(iroh::address_lookup::PkarrResolver::n0_dns());
            }
        }
        // Preserve the Mac ports in the ticket across pause, relaunch and
        // resume. A direct link has no directory that can repair a stale port.
        if pin_ports {
            for ip in [IpAddr::from([0; 4]), IpAddr::from([0; 16])] {
                if let Some(addr) = profile
                    .addresses
                    .iter()
                    .find(|a| a.is_ipv4() == ip.is_ipv4())
                {
                    builder = builder
                        .bind_addr(SocketAddr::new(ip, addr.port()))
                        .map_err(|e| e.to_string())?;
                }
            }
        }
        #[cfg(test)]
        if self.network == TestNetwork::Loopback {
            let port = if pin_ports {
                profile.addresses.first().map_or(0, SocketAddr::port)
            } else {
                0
            };
            builder = builder
                .clear_address_lookup()
                .clear_ip_transports()
                .relay_mode(RelayMode::Disabled)
                .bind_addr(SocketAddr::from(([127, 0, 0, 1], port)))
                .map_err(|e| e.to_string())?;
        } else if self.network == TestNetwork::RelayOnly && !direct {
            // The opt-in internet test must not take a local shortcut.
            builder = builder.clear_ip_transports();
        }
        Ok(builder)
    }
}
