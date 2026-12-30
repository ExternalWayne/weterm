use super::*;
use iroh::endpoint::Connection;
use network::DIRECT_UNAVAILABLE;
use std::os::unix::net::UnixStream;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use tokio::sync::{Mutex, Notify};
use tokio::time::timeout;

const OFFLINE: &str = "电脑已断开。请确认 Mac 已联网且 WeTerm 已打开共享。";
const DENIED: &str = "Mac 未授权此连接，请检查配对和已保存的 IP、端口。";
const UNAVAILABLE: &str = "Mac 无法连接此 SSH 服务，请检查服务器后重试。";
// A cold relay lookup and QUIC handshake can outlast a control request.
const RELAY_DIAL_TIMEOUT: Duration = Duration::from_secs(25);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneStatus {
    desktop_id: Option<String>,
    mode: LinkMode,
    relays: Vec<String>,
    direct_only: bool,
    can_restrict: bool,
    path: Option<PathStatus>,
    connected: bool,
    connection_id: Option<u32>,
    targets: Vec<Target>,
    error: Option<String>,
}

impl PhoneStatus {
    fn from_record(
        record: Option<&Pairing>,
        connection: Option<(&Connection, u32)>,
        error: Option<String>,
    ) -> Self {
        let profile = record.map(|p| &p.profile);
        let live = connection.filter(|(c, _)| c.close_reason().is_none());
        Self {
            desktop_id: record.map(|p| p.peer.to_string()),
            mode: profile.map(|p| p.mode).unwrap_or_default(),
            relays: profile.map(Profile::custom_urls).unwrap_or_default(),
            direct_only: record
                .is_some_and(|p| p.direct_only || p.profile.mode == LinkMode::Direct),
            can_restrict: profile
                .is_some_and(|p| p.mode != LinkMode::Direct && !p.addresses.is_empty()),
            path: live.and_then(|(c, _)| PathStatus::selected(c)),
            connected: live.is_some(),
            connection_id: live.map(|(_, id)| id),
            targets: record.map(|p| p.targets.clone()).unwrap_or_default(),
            error,
        }
    }
}

#[derive(Default)]
pub struct Phone {
    store: Arc<Store>,
    client: Mutex<Option<Client>>,
    next_id: AtomicU32,
    on_close: Option<Arc<dyn Fn(u32) + Send + Sync>>,
    cancel_sync: Notify,
}

struct Client {
    pairing: Pairing,
    endpoint: Endpoint,
    connection: Option<Connection>,
    connection_id: u32,
}

async fn request(
    conn: &Connection,
    message: &Request,
) -> Result<
    (
        Reply,
        iroh::endpoint::SendStream,
        iroh::endpoint::RecvStream,
    ),
    String,
> {
    timeout(CONTROL_TIMEOUT, async {
        let (mut send, mut recv) = conn.open_bi().await.map_err(|_| OFFLINE)?;
        send_frame(&mut send, message).await.map_err(|_| OFFLINE)?;
        let reply = read_frame(&mut recv).await.map_err(|_| OFFLINE)?;
        Ok((reply, send, recv))
    })
    .await
    .map_err(|_| OFFLINE)?
}

impl Client {
    async fn start(store: &Store, pairing: Pairing, key: SecretKey) -> Result<Self, String> {
        let endpoint = store
            .bind(key, &pairing.profile, false, pairing.direct_only)
            .await?;
        Ok(Self {
            pairing,
            endpoint,
            connection: None,
            connection_id: 0,
        })
    }

    async fn connect(&mut self, phone: &Phone) -> Result<Connection, String> {
        if let Some(connection) = self
            .connection
            .as_ref()
            .filter(|c| c.close_reason().is_none())
        {
            return Ok(connection.clone());
        }
        let direct = self.pairing.direct_only || self.pairing.profile.mode == LinkMode::Direct;
        let address = self.pairing.profile.peer_addr(self.pairing.peer, direct)?;
        let unreachable = if direct { DIRECT_UNAVAILABLE } else { OFFLINE };
        let dial_timeout = if direct {
            CONTROL_TIMEOUT
        } else {
            RELAY_DIAL_TIMEOUT
        };
        let connection = timeout(dial_timeout, self.endpoint.connect(address, ALPN))
            .await
            .map_err(|_| unreachable)?
            .map_err(|_| unreachable)?;
        if connection.remote_id() != self.pairing.peer {
            return Err(DENIED.into());
        }
        // iroh keeps IP paths primary and the relay as backup. Allow NAT
        // traversal a short head start before sending the first request.
        let selected_ip = timeout(Duration::from_millis(1200), async {
            connection
                .paths_stream()
                .wait_any(|p| p.is_selected() && p.is_ip())
                .await
                .is_some()
        })
        .await
        .unwrap_or(false);
        if direct && !selected_ip {
            connection.close(0u8.into(), b"direct only");
            return Err(DIRECT_UNAVAILABLE.into());
        }
        if connection.close_reason().is_some() {
            return Err(unreachable.into());
        }
        // A late close from the previous connection must never mark a new
        // connection to the same Mac offline. IDs are local to this process.
        let id = phone.next_id.fetch_add(1, Ordering::Relaxed);
        self.connection_id = id;
        if let Some(notify) = phone.on_close.clone() {
            let watched = connection.clone();
            tokio::spawn(async move {
                watched.closed().await;
                notify(id);
            });
        }
        self.connection = Some(connection.clone());
        Ok(connection)
    }

    async fn sync(&mut self, phone: &Phone, refresh: bool) -> Result<(), String> {
        if refresh {
            self.endpoint.network_change().await;
        }
        let conn = self.connect(phone).await?;
        let (reply, _, _) = request(&conn, &Request::List { refresh }).await?;
        let targets = match reply {
            Reply::Targets(list) if list.iter().all(|t| valid_destination(t.address())) => list,
            Reply::Denied => return Err(DENIED.into()),
            _ => return Err("无法读取 Mac 保存的 SSH 地址。".into()),
        };
        let mut profile = self.pairing.profile.clone();
        if profile.learn_direct(&conn) || self.pairing.targets != targets {
            let mut updated = self.pairing.clone();
            updated.targets = targets;
            updated.profile = profile;
            phone.store.save(&updated)?;
            self.pairing = updated;
        }
        Ok(())
    }
}

impl Phone {
    pub fn with_close_handler(mut self, notify: impl Fn(u32) + Send + Sync + 'static) -> Self {
        self.on_close = Some(Arc::new(notify));
        self
    }

    pub(super) async fn pair(&self, code: &str, direct_only: bool) -> Result<PhoneStatus, String> {
        let ticket = Ticket::decode(code)?;
        let mut guard = self.client.lock().await;
        if guard.is_some() || self.store.load()?.is_some() {
            return Err("请先解除现有配对。".into());
        }
        let key = SecretKey::generate();
        let pairing = Pairing {
            identity: key.public(),
            peer: ticket.desktop,
            enabled: true,
            profile: ticket.profile,
            direct_only,
            targets: Vec::new(),
        };
        if direct_only && pairing.profile.addresses.is_empty() {
            return Err(DIRECT_UNAVAILABLE.into());
        }
        let mut client = Client::start(&self.store, pairing, key).await?;
        let conn = client.connect(self).await?;
        // Fail locally before consuming the Mac's single-use invitation if
        // the phone cannot persist this identity. Undo a refused pairing.
        if let Err(error) = self
            .store
            .create(&client.pairing, client.endpoint.secret_key())
        {
            client.endpoint.close().await;
            return Err(error);
        }
        let result = request(&conn, &Request::Pair(ticket.token)).await;
        if !matches!(result, Ok((Reply::Paired, _, _))) {
            client.endpoint.close().await;
            self.store.forget()?;
            return Err(result
                .err()
                .unwrap_or_else(|| "配对未获批准，请检查 Mac 或重新生成配对码。".into()));
        }
        *guard = Some(client);
        drop(guard);
        self.status(true, false).await
    }

    pub(super) async fn status(&self, sync: bool, refresh: bool) -> Result<PhoneStatus, String> {
        let mut guard = self.client.lock().await;
        if guard.is_none() {
            let Some(record) = self.store.load()? else {
                return Ok(PhoneStatus::from_record(None, None, None));
            };
            if !sync {
                return Ok(PhoneStatus::from_record(Some(&record), None, None));
            }
            let key = self.store.key(record.identity)?;
            *guard = Some(Client::start(&self.store, record, key).await?);
        }
        let client = guard.as_mut().ok_or(OFFLINE)?;
        if sync {
            let result = tokio::select! {
                _ = self.cancel_sync.notified() => return Err(OFFLINE.into()),
                result = client.sync(self, refresh) => result,
            };
            if let Err(error) = result {
                if let Some(conn) = client.connection.take() {
                    conn.close(0u8.into(), b"disconnected");
                }
                return Ok(PhoneStatus::from_record(
                    Some(&client.pairing),
                    None,
                    Some(error),
                ));
            }
        }
        Ok(PhoneStatus::from_record(
            Some(&client.pairing),
            client
                .connection
                .as_ref()
                .map(|c| (c, client.connection_id)),
            None,
        ))
    }

    pub(super) async fn restrict(&self, direct_only: bool) -> Result<PhoneStatus, String> {
        self.cancel_sync.notify_waiters();
        let mut guard = self.client.lock().await;
        let mut pairing = self.store.load()?.ok_or(OFFLINE)?;
        if pairing.profile.mode == LinkMode::Direct || pairing.profile.addresses.is_empty() {
            return Err("此配对不支持切换，请在 Mac 上选择模式后重新扫码。".into());
        }
        if pairing.direct_only != direct_only {
            if let Some(conn) = guard.as_ref().and_then(|c| c.connection.as_ref()) {
                if conn.remote_id() == pairing.peer && conn.close_reason().is_none() {
                    pairing.profile.learn_direct(conn);
                }
            }
            pairing.direct_only = direct_only;
            self.store.save(&pairing)?;
            // Rebuild from the pinned profile on next sync. A failed direct
            // attempt must never reactivate the previous relay-capable client.
            if let Some(old) = guard.take() {
                old.endpoint.close().await;
            }
        }
        drop(guard);
        self.status(true, false).await
    }

    pub(super) async fn forget(&self) -> Result<(), String> {
        // An offline reconnect can spend a full timeout waiting for the Mac.
        // Unpairing is local and should not wait on the network.
        self.cancel_sync.notify_waiters();
        let mut guard = self.client.lock().await;
        if let Some(client) = guard.take() {
            client.endpoint.close().await;
        }
        self.store.forget()
    }

    #[cfg(all(test, target_os = "macos"))]
    pub(super) fn test_client(store: Arc<Store>) -> Self {
        Self {
            store,
            ..Self::default()
        }
    }

    #[cfg(all(test, target_os = "macos"))]
    pub(super) async fn test_request(&self, message: Request) -> Result<Reply, String> {
        let guard = self.client.lock().await;
        let conn = guard
            .as_ref()
            .and_then(|client| client.connection.as_ref())
            .ok_or(OFFLINE)?;
        Ok(request(conn, &message).await?.0)
    }

    pub async fn route(
        &self,
        desktop_id: &str,
        host: &str,
        port: u16,
    ) -> Result<PhoneRoute, String> {
        let addr = SocketAddr::new(host.parse().map_err(|_| DENIED)?, port);
        let guard = self.client.lock().await;
        let client = guard.as_ref().ok_or(OFFLINE)?;
        if client.pairing.peer.to_string() != desktop_id
            || !client
                .pairing
                .targets
                .iter()
                .any(|entry| entry.address() == addr)
        {
            return Err(DENIED.into());
        }
        let conn = client
            .connection
            .as_ref()
            .filter(|c| c.close_reason().is_none())
            .ok_or(OFFLINE)?;
        Ok(PhoneRoute {
            addr,
            conn: conn.clone(),
            runtime: tokio::runtime::Handle::current(),
        })
    }
}

// libssh2 consumes a synchronous file descriptor. A private socket pair
// connects it to one QUIC stream without ever opening a local proxy port.
#[derive(Clone)]
pub struct PhoneRoute {
    addr: SocketAddr,
    conn: Connection,
    runtime: tokio::runtime::Handle,
}

impl PhoneRoute {
    pub fn desktop_id(&self) -> EndpointId {
        self.conn.remote_id()
    }

    pub fn socket(&self, host: &str, port: u16) -> Result<UnixStream, String> {
        if self.addr != SocketAddr::new(host.parse().map_err(|_| DENIED)?, port) {
            return Err(DENIED.into());
        }
        self.runtime.block_on(async {
            let (reply, send, recv) = request(&self.conn, &Request::Open(self.addr)).await?;
            match reply {
                Reply::Opened => (),
                Reply::Denied => return Err(DENIED.into()),
                _ => return Err(UNAVAILABLE.into()),
            }
            let (ssh, bridge) = UnixStream::pair().map_err(|e| e.to_string())?;
            bridge.set_nonblocking(true).map_err(|e| e.to_string())?;
            let bridge = tokio::net::UnixStream::from_std(bridge).map_err(|e| e.to_string())?;
            tokio::spawn(pipe(bridge, send, recv));
            Ok(ssh)
        })
    }
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub fn phone_link_preview(code: String) -> Result<PhoneStatus, String> {
    let ticket = Ticket::decode(&code)?;
    Ok(PhoneStatus {
        desktop_id: Some(ticket.desktop.to_string()),
        mode: ticket.profile.mode,
        relays: ticket.profile.custom_urls(),
        direct_only: ticket.profile.mode == LinkMode::Direct,
        can_restrict: ticket.profile.mode != LinkMode::Direct
            && !ticket.profile.addresses.is_empty(),
        path: None,
        connected: false,
        connection_id: None,
        targets: Vec::new(),
        error: None,
    })
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn phone_link_pair(
    phone: tauri::State<'_, Arc<Phone>>,
    code: String,
    direct_only: Option<bool>,
) -> Result<PhoneStatus, String> {
    phone.pair(&code, direct_only.unwrap_or_default()).await
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn phone_link_restrict(
    phone: tauri::State<'_, Arc<Phone>>,
    direct_only: bool,
) -> Result<PhoneStatus, String> {
    phone.restrict(direct_only).await
}

// Read transport stats while in a terminal without issuing a catalog request
// or creating a new connection for a session that already ended.
#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn phone_link_path(
    phone: tauri::State<'_, Arc<Phone>>,
    desktop_id: String,
    wake: bool,
) -> Result<Option<PathStatus>, String> {
    let (endpoint, connection) = {
        let guard = phone.client.lock().await;
        let client = guard
            .as_ref()
            .filter(|c| c.pairing.peer.to_string() == desktop_id)
            .ok_or(OFFLINE)?;
        (
            client.endpoint.clone(),
            client.connection.clone().ok_or(OFFLINE)?,
        )
    };
    if wake {
        endpoint.network_change().await;
    }
    if connection.close_reason().is_some() {
        return Err(OFFLINE.into());
    }
    Ok(PathStatus::selected(&connection))
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn phone_link_status(
    phone: tauri::State<'_, Arc<Phone>>,
    sync: bool,
    refresh: bool,
) -> Result<PhoneStatus, String> {
    phone.status(sync, refresh).await
}

#[cfg(target_os = "ios")]
#[tauri::command]
pub async fn phone_link_forget(phone: tauri::State<'_, Arc<Phone>>) -> Result<(), String> {
    phone.forget().await
}
