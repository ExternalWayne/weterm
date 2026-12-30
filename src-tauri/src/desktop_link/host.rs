use super::*;
use iroh::endpoint::Connection;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime};
use tokio::net::TcpStream;
use tokio::sync::{watch, Mutex as AsyncMutex, Semaphore};
use tokio::time::timeout;

const LIFETIME: Duration = Duration::from_secs(300);
const NOT_PAIRED: &str = "还未配对，请先生成二维码。";

#[cfg(test)]
mod tests;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostStatus {
    running: bool,
    online: bool,
    connected: bool,
    peer_id: Option<String>,
    device_id: Option<String>,
    count: usize,
    mode: LinkMode,
    relays: Vec<String>,
    path: Option<PathStatus>,
    error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Invitation {
    code: String,
    expires_in: u64,
}

struct Authorization {
    active: bool,
    invitation: Option<([u8; TOKEN_BYTES], Instant, SystemTime)>,
    phone: Option<EndpointId>,
    connection: Option<Connection>,
}

struct Health {
    checked: Option<Instant>,
    available: Option<bool>,
    // Removing this entry drops the sender and terminates all its streams.
    lifetime: watch::Sender<()>,
}

// A large group of slow or offline hosts must not monopolize all four slots.
// Schedule unknown, then oldest results first. Store the refresh request in
// the entry itself so an address waiting for a free slot is not forgotten.
fn due_checks(
    addresses: &[SocketAddr],
    health: &mut HashMap<SocketAddr, Health>,
    refresh: bool,
    now: Instant,
) -> Vec<SocketAddr> {
    let mut due = Vec::new();
    for &addr in addresses {
        let Some(entry) = health.get_mut(&addr) else {
            continue;
        };
        let age = entry.checked.map(|t| now.saturating_duration_since(t));
        if refresh && age.is_some_and(|age| age >= Duration::from_secs(10)) {
            entry.available = None;
        }
        let interval = match entry.available {
            None => 10, // longer than the SSH banner timeout
            Some(false) => 30,
            Some(true) => 120,
        };
        if age.is_none_or(|age| age >= Duration::from_secs(interval)) {
            due.push(addr);
        }
    }
    due.sort_by_key(|addr| health[addr].checked);
    due
}

#[derive(Default)]
pub struct Host {
    store: Arc<Store>,
    service: AsyncMutex<Option<Arc<Service>>>,
    startup_error: Mutex<Option<String>>,
}

struct Service {
    store: Arc<Store>,
    endpoint: Endpoint,
    profile: Profile,
    auth: Mutex<Authorization>,
    health: Mutex<HashMap<SocketAddr, Health>>,
    checks: Arc<Semaphore>,
    streams: Arc<Semaphore>,
}

fn saved_addresses(store: &Store) -> Result<Vec<SocketAddr>, String> {
    let bytes = match std::fs::read(store.dir()?.join("connections.json")) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.to_string()),
    };
    let entries = serde_json::from_slice::<Vec<crate::SavedConnection>>(&bytes)
        .map_err(|_| "无法读取已保存的 SSH 地址。")?;
    let mut seen = HashSet::new();
    Ok(entries
        .into_iter()
        .filter_map(|entry| {
            let host = entry.host.trim().parse::<IpAddr>().ok()?;
            let addr = SocketAddr::new(host, entry.port);
            (valid_destination(addr) && seen.insert(addr)).then_some(addr)
        })
        .collect())
}

impl Host {
    pub async fn restore(&self) {
        if let Err(error) = self.resume(false).await {
            *self.startup_error.lock().unwrap() = Some(error);
        }
    }

    // Closing the app ends this transport but must not persist a pause.
    // Flush QUIC's close notification before the runtime disappears.
    pub async fn shutdown(&self) {
        let mut service = self.service.lock().await;
        if let Some(active) = service.take() {
            let _ = active.deactivate(false);
            active.endpoint.close().await;
        }
    }

    async fn resume(&self, explicit: bool) -> Result<(), String> {
        let mut service = self.service.lock().await;
        if service.as_ref().is_some_and(|s| !s.endpoint.is_closed()) {
            return Ok(());
        }
        let Some(mut pairing) = self.store.load()? else {
            return if explicit {
                Err(NOT_PAIRED.into())
            } else {
                Ok(())
            };
        };
        if !pairing.enabled && !explicit {
            return Ok(());
        }
        let key = self.store.key(pairing.identity)?;
        let endpoint = self.store.bind(key, &pairing.profile, true, false).await?;
        let mut changed = !pairing.enabled;
        // If another process still holds the ticket port, remember the new
        // one on the Mac too, for the next automatic restore.
        let bound = endpoint.bound_sockets();
        for hint in &mut pairing.profile.addresses {
            if let Some(addr) = bound.iter().find(|a| a.is_ipv4() == hint.is_ipv4()) {
                changed |= hint.port() != addr.port();
                hint.set_port(addr.port());
            }
        }
        if changed {
            pairing.enabled = true;
            self.store.save(&pairing)?;
        }
        *service = Some(Service::start(
            self.store.clone(),
            endpoint,
            pairing.profile,
            Some(pairing.peer),
            None,
        ));
        *self.startup_error.lock().unwrap() = None;
        Ok(())
    }

    async fn invite(&self, mode: LinkMode, relay: Option<String>) -> Result<Invitation, String> {
        let mut service = self.service.lock().await;
        if self.store.load()?.is_some() {
            return Err("已有配对的手机。请先解除配对。".into());
        }
        let mut profile = Profile::new(mode, relay.as_deref().unwrap_or_default())?;
        if let Some(old) = service.as_ref() {
            old.deactivate(true)?;
            old.endpoint.close().await;
        }
        let key = SecretKey::generate();
        let endpoint = self.store.bind(key, &profile, true, false).await?;
        if let Err(error) = profile.advertise(&endpoint).await {
            endpoint.close().await;
            return Err(error);
        }
        let mut token = [0u8; TOKEN_BYTES];
        getrandom::fill(&mut token).map_err(|e| e.to_string())?;
        let code = Ticket {
            desktop: endpoint.id(),
            token,
            profile: profile.clone(),
        }
        .encode()?;
        *service = Some(Service::start(
            self.store.clone(),
            endpoint,
            profile,
            None,
            Some(token),
        ));
        *self.startup_error.lock().unwrap() = None;
        Ok(Invitation {
            code,
            expires_in: LIFETIME.as_secs(),
        })
    }

    async fn stop(&self, forget: bool, invitation_only: bool) -> Result<(), String> {
        let mut service = self.service.lock().await;
        if let Some(active) = service.as_ref() {
            active.deactivate(invitation_only)?;
            active.endpoint.close().await;
        }
        *service = None;
        *self.startup_error.lock().unwrap() = None;
        if forget {
            self.store.forget()?;
        } else if !invitation_only {
            if let Some(mut pairing) = self.store.load()? {
                pairing.enabled = false;
                self.store.save(&pairing)?;
            }
        }
        Ok(())
    }

    pub async fn saved_changed(&self) {
        if let Some(service) = self.service.lock().await.as_ref() {
            let _ = service.sync_addresses();
        }
    }

    async fn status(&self) -> Result<HostStatus, String> {
        let service = self.service.lock().await;
        let active = service.as_ref().filter(|s| !s.endpoint.is_closed());
        let pairing = self.store.load()?;
        let connection = active
            .and_then(|s| s.auth.lock().unwrap().connection.clone())
            .filter(|c| c.close_reason().is_none());
        let profile = pairing
            .as_ref()
            .map(|p| &p.profile)
            .or_else(|| active.map(|s| &s.profile));
        Ok(HostStatus {
            running: active.is_some(),
            online: active.is_some_and(|s| {
                s.profile.mode == LinkMode::Direct
                    || s.endpoint.addr().relay_urls().next().is_some()
            }),
            connected: connection.is_some(),
            path: connection.as_ref().and_then(PathStatus::selected),
            peer_id: pairing.as_ref().map(|p| p.peer.to_string()),
            device_id: active
                .map(|s| s.endpoint.id().to_string())
                .or_else(|| pairing.as_ref().map(|p| p.identity.to_string())),
            count: saved_addresses(&self.store)?.len(),
            mode: profile.map(|p| p.mode).unwrap_or_default(),
            relays: profile.map(Profile::custom_urls).unwrap_or_default(),
            error: self.startup_error.lock().unwrap().clone(),
        })
    }
}

impl Service {
    fn start(
        store: Arc<Store>,
        endpoint: Endpoint,
        profile: Profile,
        phone: Option<EndpointId>,
        token: Option<[u8; TOKEN_BYTES]>,
    ) -> Arc<Self> {
        let service = Arc::new(Self {
            store,
            endpoint,
            profile,
            auth: Mutex::new(Authorization {
                active: true,
                phone,
                connection: None,
                invitation: token
                    .map(|t| (t, Instant::now() + LIFETIME, SystemTime::now() + LIFETIME)),
            }),
            health: Mutex::new(HashMap::new()),
            checks: Arc::new(Semaphore::new(4)),
            streams: Arc::new(Semaphore::new(48)),
        });
        tokio::spawn(service.clone().accept());
        if token.is_some() {
            let weak = Arc::downgrade(&service);
            tokio::spawn(async move {
                tokio::time::sleep(LIFETIME).await;
                if let Some(service) = weak.upgrade() {
                    if service.deactivate(true).is_ok() {
                        service.endpoint.close().await;
                    }
                }
            });
        }
        service
    }

    fn deactivate(&self, invitation_only: bool) -> Result<(), String> {
        let mut auth = self.auth.lock().unwrap();
        if invitation_only && auth.phone.is_some() {
            return Err("手机已经配对。".into());
        }
        auth.active = false;
        auth.invitation = None;
        if let Some(connection) = auth.connection.take() {
            connection.close(0u8.into(), b"disabled");
        }
        self.health.lock().unwrap().clear();
        Ok(())
    }

    fn authorize(&self, conn: &Connection, request: &Request) -> bool {
        let mut auth = self.auth.lock().unwrap();
        if !auth.active {
            return false;
        }
        let id = conn.remote_id();
        if let Request::Pair(token) = request {
            let Some((expected, expires, wall_expiry)) = auth.invitation else {
                return false;
            };
            if auth.phone.is_some()
                || Instant::now() >= expires
                || SystemTime::now() >= wall_expiry
                || token != &expected
            {
                return false;
            }
            let pairing = Pairing {
                identity: self.endpoint.id(),
                peer: id,
                profile: self.profile.clone(),
                direct_only: false,
                enabled: true,
                targets: Vec::new(),
            };
            if self
                .store
                .create(&pairing, self.endpoint.secret_key())
                .is_err()
            {
                return false;
            }
            auth.invitation = None;
            auth.phone = Some(id);
        }
        if auth.phone != Some(id) {
            return false;
        }
        if let Some(previous) = auth.connection.replace(conn.clone()) {
            if previous.stable_id() != conn.stable_id() {
                previous.close(0u8.into(), b"reconnected");
            }
        }
        true
    }

    async fn accept(self: Arc<Self>) {
        let slots = Arc::new(Semaphore::new(8));
        while let Some(incoming) = self.endpoint.accept().await {
            let Ok(slot) = slots.clone().try_acquire_owned() else {
                incoming.refuse();
                continue;
            };
            let service = self.clone();
            tokio::spawn(async move {
                let _slot = slot;
                let Ok(Ok(conn)) = timeout(CONTROL_TIMEOUT, incoming).await else {
                    return;
                };
                let unknown = service.auth.lock().unwrap().phone != Some(conn.remote_id());
                // Unpaired connections get just one short-lived attempt.
                if unknown {
                    let Ok(Ok((send, recv))) = timeout(CONTROL_TIMEOUT, conn.accept_bi()).await
                    else {
                        return;
                    };
                    service.clone().handle(conn.clone(), send, recv).await;
                    if service.auth.lock().unwrap().phone != Some(conn.remote_id()) {
                        return;
                    }
                }
                while let Ok((send, recv)) = conn.accept_bi().await {
                    let Ok(slot) = service.streams.clone().try_acquire_owned() else {
                        continue;
                    };
                    let service = service.clone();
                    let conn = conn.clone();
                    tokio::spawn(async move {
                        let _slot = slot;
                        service.handle(conn, send, recv).await;
                    });
                }
            });
        }
    }

    async fn handle(
        self: Arc<Self>,
        conn: Connection,
        mut send: iroh::endpoint::SendStream,
        mut recv: iroh::endpoint::RecvStream,
    ) {
        let Ok(Ok(request)) = timeout(CONTROL_TIMEOUT, read_frame::<_, Request>(&mut recv)).await
        else {
            return;
        };
        let reply = if !self.authorize(&conn, &request) {
            Reply::Denied
        } else {
            match request {
                Request::Pair(_) => Reply::Paired,
                Request::List { refresh } => match self.catalog(refresh) {
                    Ok(targets) => Reply::Targets(targets),
                    Err(_) => Reply::Unavailable,
                },
                Request::Open(addr) => {
                    let Some(mut lifetime) = self.allowed(addr) else {
                        let _ = send_frame(&mut send, &Reply::Denied).await;
                        return;
                    };
                    let opened = tokio::select! {
                        result = connect_ssh(addr) => result,
                        _ = lifetime.changed() => return,
                        _ = conn.closed() => return,
                    };
                    self.checked(addr, None, opened.is_some());
                    if let Some((tcp, banner)) = opened {
                        if self.allowed(addr).is_none() {
                            return;
                        }
                        if send_frame(&mut send, &Reply::Opened).await.is_err()
                            || send.write_all(&banner).await.is_err()
                        {
                            return;
                        }
                        tokio::select! {
                            _ = lifetime.changed() => {},
                            _ = conn.closed() => {},
                            _ = pipe(tcp, send, recv) => {},
                        }
                        return;
                    }
                    Reply::Unavailable
                }
            }
        };
        let _ = timeout(CONTROL_TIMEOUT, send_frame(&mut send, &reply)).await;
        let _ = send.finish();
    }

    fn sync_addresses(&self) -> Result<Vec<SocketAddr>, String> {
        let mut health = self.health.lock().unwrap();
        let addresses = saved_addresses(&self.store);
        let keep: HashSet<_> = addresses.iter().flatten().copied().collect();
        health.retain(|addr, _| keep.contains(addr));
        for addr in keep {
            health.entry(addr).or_insert_with(|| Health {
                checked: None,
                available: None,
                lifetime: watch::channel(()).0,
            });
        }
        addresses
    }

    fn allowed(&self, addr: SocketAddr) -> Option<watch::Receiver<()>> {
        self.sync_addresses().ok()?;
        self.health
            .lock()
            .unwrap()
            .get(&addr)
            .map(|h| h.lifetime.subscribe())
    }

    fn checked(&self, addr: SocketAddr, started: Option<Instant>, available: bool) {
        if let Some(h) = self.health.lock().unwrap().get_mut(&addr) {
            if started.is_none() || h.checked == started {
                h.checked = Some(Instant::now());
                h.available = Some(available);
            }
        }
    }

    fn catalog(self: &Arc<Self>, refresh: bool) -> Result<Vec<Target>, String> {
        let addresses = self.sync_addresses()?;
        let mut health = self.health.lock().unwrap();
        let now = Instant::now();
        for addr in due_checks(&addresses, &mut health, refresh, now) {
            let Ok(slot) = self.checks.clone().try_acquire_owned() else {
                break;
            };
            let Some(h) = health.get_mut(&addr) else {
                continue;
            };
            h.checked = Some(now);
            let mut lifetime = h.lifetime.subscribe();
            let service = self.clone();
            tokio::spawn(async move {
                let _slot = slot;
                tokio::select! {
                    _ = lifetime.changed() => {},
                    result = connect_ssh(addr) => service.checked(addr, Some(now), result.is_some()),
                }
            });
        }
        Ok(addresses
            .into_iter()
            .filter_map(|addr| {
                Some(Target {
                    host: addr.ip(),
                    port: addr.port(),
                    available: health.get(&addr)?.available,
                })
            })
            .collect())
    }
}

// Never offer a general-purpose socket forwarder. A saved service must
// actually speak SSH before receiving any bytes from the paired client.
async fn connect_ssh(addr: SocketAddr) -> Option<(TcpStream, Vec<u8>)> {
    timeout(Duration::from_secs(6), async {
        let mut stream = TcpStream::connect(addr).await.ok()?;
        let _ = stream.set_nodelay(true);
        let mut buffer = [0u8; 4096];
        let mut len = 0;
        while len < buffer.len() {
            let n = stream.read(&mut buffer[len..]).await.ok()?;
            if n == 0 {
                return None;
            }
            len += n;
            if buffer[..len].split_inclusive(|b| *b == b'\n').any(|line| {
                line.ends_with(b"\n")
                    && (line.starts_with(b"SSH-2.0-") || line.starts_with(b"SSH-1.99-"))
            }) {
                return Some((stream, buffer[..len].to_vec()));
            }
        }
        None
    })
    .await
    .ok()
    .flatten()
}

#[tauri::command]
pub async fn desktop_link_status(host: tauri::State<'_, Arc<Host>>) -> Result<HostStatus, String> {
    host.status().await
}

#[tauri::command]
pub async fn desktop_link_invite(
    host: tauri::State<'_, Arc<Host>>,
    mode: Option<LinkMode>,
    relay: Option<String>,
) -> Result<Invitation, String> {
    let mode = mode.unwrap_or_else(|| {
        if relay.as_deref().is_some_and(|s| !s.trim().is_empty()) {
            LinkMode::Custom
        } else {
            LinkMode::Smart
        }
    });
    host.invite(mode, relay).await
}

#[tauri::command]
pub async fn desktop_link_control(
    host: tauri::State<'_, Arc<Host>>,
    action: String,
) -> Result<HostStatus, String> {
    match action.as_str() {
        "cancel" => host.stop(false, true).await?,
        "pause" => host.stop(false, false).await?,
        "resume" => host.resume(true).await?,
        "forget" => host.stop(true, false).await?,
        _ => return Err("无效操作。".into()),
    }
    host.status().await
}
