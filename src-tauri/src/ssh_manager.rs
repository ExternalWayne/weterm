use serde::Serialize;
use ssh2::{Channel, CheckResult, HashType, HostKeyType, KnownHostFileKind, KnownHostKeyFormat, Session, Sftp};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

static KNOWN_HOSTS_LOCK: Mutex<()> = Mutex::new(());

/// POSIX mode bits for local files (None on Windows, where ACLs have no mode).
fn local_file_mode(meta: &std::fs::Metadata) -> Option<u32> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        Some(meta.permissions().mode())
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        None
    }
}

const CONNECT_TIMEOUT_SECS: u64 = 8;
const SSH_TIMEOUT_MS: u32 = 15_000;
const EXEC_TIMEOUT_MS: u32 = 30_000;

fn connect_tcp(host: &str, port: u16) -> Result<TcpStream, String> {
    let addresses = (host, port)
        .to_socket_addrs()
        .map_err(|e| format!("Resolve {host}:{port}: {e}"))?;
    let deadline = Instant::now() + Duration::from_secs(CONNECT_TIMEOUT_SECS);
    let mut last_error = "No address found".to_string();
    for address in addresses {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        match TcpStream::connect_timeout(&address, remaining.min(Duration::from_secs(3))) {
            Ok(tcp) => {
                let _ = tcp.set_nodelay(true);
                return Ok(tcp);
            }
            Err(e) => last_error = e.to_string(),
        }
    }
    Err(format!("TCP connect {host}:{port}: {last_error}"))
}

#[derive(Clone)]
pub enum SshRoute {
    Direct,
    #[cfg(any(target_os = "ios", all(target_os = "macos", test)))]
    Desktop(Arc<crate::desktop_link::phone::PhoneRoute>),
}

impl SshRoute {
    fn handshake(&self, host: &str, port: u16) -> Result<Session, String> {
        let mut session = Session::new().map_err(|e| e.to_string())?;
        match self {
            Self::Direct => session.set_tcp_stream(connect_tcp(host, port)?),
            #[cfg(any(target_os = "ios", all(target_os = "macos", test)))]
            Self::Desktop(route) => session.set_tcp_stream(route.socket(host, port)?),
        }
        session.set_timeout(SSH_TIMEOUT_MS);
        session.handshake().map_err(|e| format!("Handshake: {e}"))?;
        Ok(session)
    }

    // Two private networks may have the same IP:port and different keys.
    fn known_hosts(&self) -> Result<std::path::PathBuf, String> {
        let path = known_hosts_path()?;
        match self {
            Self::Direct => Ok(path),
            #[cfg(any(target_os = "ios", all(target_os = "macos", test)))]
            Self::Desktop(route) => Ok(path.with_file_name(format!("known_hosts.{}", route.desktop_id()))),
        }
    }
}

fn known_hosts_path() -> Result<std::path::PathBuf, String> {
    let dir = super::data_dir()?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("mkdir .weterm: {}", e))?;
    Ok(dir.join("known_hosts"))
}

pub fn clear_known_hosts() -> Result<(), String> {
    let _guard = KNOWN_HOSTS_LOCK.lock().map_err(|e| e.to_string())?;
    let path = known_hosts_path()?;
    if path.exists() {
        std::fs::remove_file(&path).map_err(|e| format!("remove known_hosts: {}", e))?;
    }
    Ok(())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostKeyProbe {
    pub host: String,
    pub port: u16,
    pub known: bool,
    pub challenge_id: Option<String>,
    pub key_type: String,
    pub fingerprint: String,
}

struct PendingHostKey {
    path: std::path::PathBuf,
    host: String,
    port: u16,
    key: Vec<u8>,
    key_type: HostKeyType,
    session: Session,
    created_at: Instant,
}

/// Holds untrusted handshake results only in memory until the user confirms the
/// displayed SHA-256 fingerprint. A rejection or a closed prompt simply drops
/// the pending SSH session and never touches known_hosts.
#[derive(Default)]
pub struct HostKeyTrustManager {
    pending: Mutex<HashMap<String, PendingHostKey>>,
}

impl HostKeyTrustManager {
    pub fn probe(&self, host: &str, port: u16, route: &SshRoute) -> Result<HostKeyProbe, String> {
        let session = route.handshake(host, port)?;
        let (key, key_type) = session
            .host_key()
            .ok_or_else(|| "No host key received from server".to_string())?;
        let key = key.to_vec();
        let fingerprint = host_key_fingerprint(&session)?;
        let key_type_name = host_key_type_name(key_type).to_string();
        let path = route.known_hosts()?;
        let known = {
            let _guard = KNOWN_HOSTS_LOCK.lock().map_err(|e| e.to_string())?;
            let mut kh = session
                .known_hosts()
                .map_err(|e| format!("known_hosts: {e}"))?;
            read_known_hosts(&mut kh, &path)?;
            match kh.check_port(host, port, &key) {
                CheckResult::Match => true,
                CheckResult::Mismatch => return Err(host_key_changed_message(host, port)),
                CheckResult::Failure => {
                    return Err(format!("Could not verify the saved host key for {host}:{port}"))
                }
                CheckResult::NotFound => false,
            }
        };
        if known {
            return Ok(HostKeyProbe {
                host: host.to_string(),
                port,
                known: true,
                challenge_id: None,
                key_type: key_type_name,
                fingerprint,
            });
        }

        let challenge_id = super::file_ops::unique_suffix();
        let mut pending = self.pending.lock().map_err(|e| e.to_string())?;
        pending.retain(|_, value| value.created_at.elapsed() < Duration::from_secs(120));
        if pending.len() >= 16 {
            return Err("Too many pending host-key confirmations; close an old prompt and try again".into());
        }
        pending.insert(
            challenge_id.clone(),
            PendingHostKey {
                path,
                host: host.to_string(),
                port,
                key,
                key_type,
                session,
                created_at: Instant::now(),
            },
        );
        Ok(HostKeyProbe {
            host: host.to_string(),
            port,
            known: false,
            challenge_id: Some(challenge_id),
            key_type: key_type_name,
            fingerprint,
        })
    }

    pub fn confirm(&self, challenge_id: &str, accept: bool) -> Result<(), String> {
        let pending = self
            .pending
            .lock()
            .map_err(|e| e.to_string())?
            .remove(challenge_id)
            .ok_or_else(|| "Host-key prompt expired. Check the server again before connecting.".to_string())?;
        if pending.created_at.elapsed() >= Duration::from_secs(120) {
            return Err("Host-key prompt expired. Check the server again before connecting.".into());
        }
        if !accept {
            // Dropping the untrusted session is the complete rejection path.
            return Ok(());
        }

        let _guard = KNOWN_HOSTS_LOCK.lock().map_err(|e| e.to_string())?;
        let path = pending.path;
        let mut kh = pending
            .session
            .known_hosts()
            .map_err(|e| format!("known_hosts: {e}"))?;
        read_known_hosts(&mut kh, &path)?;
        match kh.check_port(&pending.host, pending.port, &pending.key) {
            CheckResult::Match => return Ok(()),
            CheckResult::Mismatch => return Err(host_key_changed_message(&pending.host, pending.port)),
            CheckResult::Failure => {
                return Err(format!("Could not verify the host key for {}:{}", pending.host, pending.port))
            }
            CheckResult::NotFound => {}
        }
        let key_format: KnownHostKeyFormat = pending.key_type.into();
        let entry = format!("[{}]:{}", pending.host, pending.port);
        kh.add(&entry, &pending.key, "weterm", key_format)
            .map_err(|e| format!("Add trusted host key: {e}"))?;
        kh.write_file(&path, KnownHostFileKind::OpenSSH)
            .map_err(|e| format!("Save trusted host key: {e}"))
    }
}

fn read_known_hosts(kh: &mut ssh2::KnownHosts, path: &Path) -> Result<(), String> {
    if path.exists() {
        kh.read_file(path, KnownHostFileKind::OpenSSH)
            .map_err(|e| format!("Read known hosts: {e}"))?;
    }
    Ok(())
}

fn host_key_changed_message(host: &str, port: u16) -> String {
    format!(
        "The SSH host key for {host}:{port} does not match the saved key. Connection blocked; verify the server identity before changing known_hosts."
    )
}

fn host_key_type_name(key_type: HostKeyType) -> &'static str {
    match key_type {
        HostKeyType::Unknown => "Unknown",
        HostKeyType::Rsa => "RSA",
        HostKeyType::Dss => "DSA",
        HostKeyType::Ecdsa256 => "ECDSA-256",
        HostKeyType::Ecdsa384 => "ECDSA-384",
        HostKeyType::Ecdsa521 => "ECDSA-521",
        HostKeyType::Ed25519 => "Ed25519",
    }
}

fn host_key_fingerprint(session: &Session) -> Result<String, String> {
    let digest = session
        .host_key_hash(HashType::Sha256)
        .ok_or_else(|| "Could not calculate the SHA-256 host-key fingerprint".to_string())?;
    Ok(format!("SHA256:{}", base64_without_padding(digest)))
}

fn base64_without_padding(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity((input.len() * 4).div_ceil(3));
    for chunk in input.chunks(3) {
        let a = chunk[0] as usize;
        let b = chunk.get(1).copied().unwrap_or(0) as usize;
        let c = chunk.get(2).copied().unwrap_or(0) as usize;
        output.push(TABLE[a >> 2] as char);
        output.push(TABLE[((a & 0x03) << 4) | (b >> 4)] as char);
        if chunk.len() > 1 {
            output.push(TABLE[((b & 0x0f) << 2) | (c >> 6)] as char);
        }
        if chunk.len() > 2 {
            output.push(TABLE[c & 0x3f] as char);
        }
    }
    output
}

/// Authentication is strictly downstream of an explicit first-use decision.
/// This check never adds unknown keys to disk.
fn verify_host_key(session: &Session, host: &str, port: u16, route: &SshRoute) -> Result<(), String> {
    let _guard = KNOWN_HOSTS_LOCK.lock().map_err(|e| e.to_string())?;
    let mut kh = session
        .known_hosts()
        .map_err(|e| format!("known_hosts: {e}"))?;
    let path = route.known_hosts()?;
    read_known_hosts(&mut kh, &path)?;
    let (key, _) = session
        .host_key()
        .ok_or_else(|| "No host key received".to_string())?;
    match kh.check_port(host, port, key) {
        CheckResult::Match => Ok(()),
        CheckResult::Mismatch => Err(host_key_changed_message(host, port)),
        CheckResult::Failure => Err(format!("Could not verify the SSH host key for {host}:{port}")),
        CheckResult::NotFound => Err(format!(
            "The host key for {host}:{port} has not been explicitly trusted. Verify and confirm its fingerprint first."
        )),
    }
}

pub struct ManagedConnection {
    pub session: Session,
    pub channel: Option<Channel>,
    pending_utf8: Vec<u8>,
    pending_error: Option<String>,
}

impl ManagedConnection {
    pub fn start_shell(&mut self) -> Result<(), String> {
        let mut ch = self
            .session
            .channel_session()
            .map_err(|e| format!("Channel: {}", e))?;
        let (w, h) = (80, 24);
        ch.request_pty("xterm-256color", None, Some((w, h, 0, 0)))
            .map_err(|e| format!("PTY: {}", e))?;
        ch.shell().map_err(|e| format!("Shell: {}", e))?;
        self.channel = Some(ch);
        Ok(())
    }

    pub fn shell_write(&mut self, data: &str) -> Result<(), String> {
        self.channel
            .as_mut()
            .ok_or("No shell")?
            .write_all(data.as_bytes())
            .map_err(|e| format!("Write: {}", e))
    }

    pub fn resize_pty(&mut self, cols: u32, rows: u32) -> Result<(), String> {
        self.channel
            .as_mut()
            .ok_or("No shell")?
            .request_pty_size(cols, rows, None, None)
            .map_err(|e| format!("Resize: {}", e))
    }

    pub fn shell_read(&mut self) -> Result<String, String> {
        let ch = self.channel.as_mut().ok_or("No shell")?;
        self.session.set_blocking(false);
        let mut buf = [0u8; 8192];
        let mut error = None;
        // Bound each poll so continuous output cannot starve input/other sessions.
        for _ in 0..32 {
            match ch.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => self.pending_utf8.extend_from_slice(&buf[..n]),
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                Err(e) => {
                    error = Some(e.to_string());
                    break;
                }
            }
        }
        self.session.set_blocking(true);
        let output = decode_utf8(&mut self.pending_utf8, ch.eof());
        if !output.is_empty() {
            if let Some(error) = error {
                self.pending_error = Some(format!("Read: {error}"));
            }
            return Ok(output);
        }
        if let Some(error) = self.pending_error.take() {
            return Err(error);
        }
        if let Some(error) = error {
            return Err(format!("Read: {error}"));
        }
        if ch.eof() {
            return Err("SSH shell closed. Reconnect this session to continue.".into());
        }
        Ok(output)
    }
}

pub struct SshManager {
    connections: HashMap<String, Arc<Mutex<ManagedConnection>>>,
}

fn open_authenticated_session(
    host: &str,
    port: u16,
    username: &str,
    password: Option<&str>,
    key_path: Option<&str>,
    route: &SshRoute,
) -> Result<Session, String> {
    let session = route.handshake(host, port)?;
    verify_host_key(&session, host, port, route)?;
    if let Some(k) = key_path {
        let expanded = super::resolve_tilde(k);
        session
            .userauth_pubkey_file(username, None, Path::new(&expanded), password)
            .map_err(|e| format!("Private key authentication: {e}"))?;
    } else if let Some(p) = password {
        session
            .userauth_password(username, p)
            .map_err(|e| format!("Password authentication: {e}"))?;
    } else {
        session
            .userauth_agent(username)
            .map_err(|e| format!("SSH agent: {e}"))?;
    }
    if !session.authenticated() {
        return Err("SSH authentication failed".into());
    }
    Ok(session)
}

/// Dedicated SSH session purely for SFTP transfers — owns its own TCP connection.
/// Because the main session is used for terminal I/O, transfers on a separate
/// connection never block typing or terminal output.
pub struct SftpSession {
    route: SshRoute,
    // Kept for teardown in integration tests; the SFTP subsystem owns its own
    // reference to the underlying session.
    #[allow(dead_code)]
    session: Session,
    // One persistent subsystem and one operation lock per TCP connection.
    // libssh2 call-level locks do not protect multi-call protocol operations.
    sftp: Mutex<Sftp>,
    // Commands (cp/monitoring) use a lazily-created independent SSH session so
    // a long-running command can never hold the SFTP operation lock.
    exec_session: Mutex<Option<Session>>,
    host: String,
    port: u16,
    username: String,
    password: Option<String>,
    key_path: Option<String>,
}

impl SftpSession {
    /// Called only after the interactive SSH login succeeds. The transfer and
    /// browsing sessions still verify the host key and authenticate separately.
    pub fn connect_pair(
        host: &str,
        port: u16,
        username: &str,
        password: Option<&str>,
        key_path: Option<&str>,
        route: &SshRoute,
    ) -> Result<(Self, Self), String> {
        let open = || Self::connect(host, port, username, password, key_path, route);
        // On a mobile link, each handshake costs several phone-to-Mac round
        // trips. Overlap the two independent QUIC streams, joining both before
        // publishing either session. Leave native TCP connection order intact.
        #[cfg(any(target_os = "ios", all(target_os = "macos", test)))]
        if matches!(route, SshRoute::Desktop(_)) {
            return std::thread::scope(|scope| {
                let Ok(transfer) = std::thread::Builder::new().spawn_scoped(scope, open) else {
                    return Ok((open()?, open()?));
                };
                let browse = open();
                let transfer = transfer.join().map_err(|_| "SFTP startup failed")??;
                Ok((transfer, browse?))
            });
        }
        Ok((open()?, open()?))
    }

    pub fn connect(
        host: &str,
        port: u16,
        username: &str,
        password: Option<&str>,
        key_path: Option<&str>,
        route: &SshRoute,
    ) -> Result<Self, String> {
        let session = open_authenticated_session(host, port, username, password, key_path, route)
            .map_err(|e| format!("SFTP {e}"))?;
        let sftp = session.sftp().map_err(|e| {
            format!("Cannot start SFTP subsystem: {e}. Check that SFTP is enabled on the server.")
        })?;
        Ok(SftpSession {
            route: route.clone(),
            session,
            sftp: Mutex::new(sftp),
            exec_session: Mutex::new(None),
            host: host.to_string(),
            port,
            username: username.to_string(),
            password: password.map(str::to_string),
            key_path: key_path.map(str::to_string),
        })
    }

    pub fn execute(&self, command: &str) -> Result<String, String> {
        let mut guard = self
            .exec_session
            .lock()
            .map_err(|e| format!("Exec session lock: {e}"))?;
        if guard.is_none() {
            let session = open_authenticated_session(
                &self.host,
                self.port,
                &self.username,
                self.password.as_deref(),
                self.key_path.as_deref(),
                &self.route,
            )
            .map_err(|e| format!("Exec {e}"))?;
            *guard = Some(session);
        }
        let result = run_command(
            guard.as_ref().expect("exec session initialized above"),
            command,
        );
        match result {
            Ok(output) => Ok(output),
            Err(CommandFailure::Status(error)) => Err(error),
            Err(CommandFailure::Transport(error)) => {
                // Drop a broken or timed-out command session so the next
                // request reconnects instead of reusing a wedged connection.
                *guard = None;
                Err(error)
            }
        }
    }

    fn transfer_sftp(&self, cancel: &AtomicBool) -> Result<MutexGuard<'_, Sftp>, String> {
        loop {
            if cancel.load(Ordering::Relaxed) {
                return Err("Cancelled".into());
            }
            match self.sftp.try_lock() {
                Ok(guard) => return Ok(guard),
                Err(std::sync::TryLockError::WouldBlock) => {
                    std::thread::sleep(Duration::from_millis(20))
                }
                Err(error) => return Err(error.to_string()),
            }
        }
    }

    pub fn sftp(&self) -> Result<MutexGuard<'_, Sftp>, String> {
        self.sftp
            .lock()
            .map_err(|e| format!("SFTP session lock: {e}"))
    }
}

/// Manages dedicated SFTP sessions, keyed by connection id.
/// Uses its own Mutex so transfers never contend with terminal operations.
pub struct TransferManager {
    sessions: HashMap<String, Arc<SftpSession>>,
}

impl TransferManager {
    pub fn new() -> Self {
        TransferManager {
            sessions: HashMap::new(),
        }
    }

    pub fn add(&mut self, id: &str, session: SftpSession) {
        self.sessions.insert(id.into(), Arc::new(session));
    }

    pub fn remove(&mut self, id: &str) {
        self.sessions.remove(id);
    }

    pub fn get(&self, id: &str) -> Result<Arc<SftpSession>, String> {
        self.sessions
            .get(id)
            .cloned()
            .ok_or_else(|| "No SFTP session".to_string())
    }

    pub fn download(
        sess: &SftpSession,
        remote: &str,
        local: &str,
        transfer_id: &str,
        app: &AppHandle,
        cancel: &Arc<AtomicBool>,
        overwrite: bool,
    ) -> Result<u64, String> {
        let sftp = sess.transfer_sftp(cancel)?;
        if sftp
            .lstat(Path::new(remote))
            .map_err(|e| format!("Inspect remote {remote}: {e}"))?
            .perm
            .unwrap_or(0)
            & 0o170000
            == 0o120000
        {
            download_link(&sftp, Path::new(remote), Path::new(local), cancel)?;
            Progress::new(app, transfer_id, 0).update(0, true);
            return Ok(0);
        }
        let total = sftp
            .stat(Path::new(remote))
            .map_err(|e| e.to_string())?
            .size
            .unwrap_or(0);
        let mut progress = Progress::new(app, transfer_id, total);
        let written = download_one(
            &sftp,
            remote,
            Path::new(local),
            cancel,
            overwrite,
            |n| progress.update(n, false),
        )?;
        progress.update(written, true);
        Ok(written)
    }

    pub fn upload(
        sess: &SftpSession,
        local: &str,
        remote: &str,
        transfer_id: &str,
        app: &AppHandle,
        cancel: &Arc<AtomicBool>,
        overwrite: bool,
    ) -> Result<u64, String> {
        let sftp = sess.transfer_sftp(cancel)?;
        if std::fs::symlink_metadata(local)
            .map_err(|e| format!("Inspect local {local}: {e}"))?
            .file_type()
            .is_symlink()
        {
            upload_new_link(&sftp, Path::new(local), Path::new(remote), cancel)?;
            Progress::new(app, transfer_id, 0).update(0, true);
            return Ok(0);
        }
        let total = std::fs::metadata(local).map_err(|e| e.to_string())?.len();
        let mut progress = Progress::new(app, transfer_id, total);
        let mut reader = std::fs::File::open(local).map_err(|e| e.to_string())?;
        let mode = local_file_mode(&reader.metadata().map_err(|e| e.to_string())?);
        let written = upload_one_with_mode(
            &sftp,
            &mut reader,
            remote,
            cancel,
            mode,
            overwrite,
            |n| progress.update(n, false),
        )?;
        progress.update(written, true);
        Ok(written)
    }

    pub fn download_dir(
        sess: &SftpSession,
        remote_dir: &str,
        local_dir: &str,
        transfer_id: &str,
        app: &AppHandle,
        cancel: &Arc<AtomicBool>,
    ) -> Result<u64, String> {
        let mut progress = Progress::new(app, transfer_id, 0);
        let written = download_tree(sess, remote_dir, local_dir, cancel, |done, total| {
            progress.total = total;
            progress.update(done, false);
        })?;
        progress.update(written, true);
        Ok(written)
    }

    #[cfg(target_os = "macos")]
    pub fn download_to_new_destination(
        sess: &SftpSession,
        remote: &str,
        destination: &str,
        is_dir: bool,
        transfer_id: &str,
        app: &AppHandle,
        cancel: &Arc<AtomicBool>,
    ) -> Result<u64, String> {
        let mut progress = Progress::new(app, transfer_id, 0);
        let written = download_new_destination(sess, remote, destination, is_dir, cancel, |done, total| {
            progress.total = total;
            progress.update(done, false);
        })?;
        progress.update(written, true);
        Ok(written)
    }

    pub fn upload_dir(
        sess: &SftpSession,
        local_dir: &str,
        remote_dir: &str,
        transfer_id: &str,
        app: &AppHandle,
        cancel: &Arc<AtomicBool>,
        exclusive_root: bool,
    ) -> Result<u64, String> {
        let mut progress = Progress::new(app, transfer_id, 0);
        let written = if exclusive_root {
            upload_tree_new(sess, local_dir, remote_dir, cancel, |done, total| {
                progress.total = total;
                progress.update(done, false);
            })?
        } else {
            upload_tree(sess, local_dir, remote_dir, cancel, |done, total| {
                progress.total = total;
                progress.update(done, false);
            })?
        };
        progress.update(written, true);
        Ok(written)
    }
}

#[cfg(target_os = "macos")]
fn download_new_destination(
    sess: &SftpSession,
    remote: &str,
    destination: &str,
    is_dir: bool,
    cancel: &AtomicBool,
    mut progress: impl FnMut(u64, u64),
) -> Result<u64, String> {
    if is_dir {
        return download_tree(sess, remote, destination, cancel, progress);
    }
    let destination = Path::new(destination);
    super::file_ops::ensure_destination_absent(destination)?;
    let parent = destination.parent().ok_or("Download destination has no parent")?;
    local_transfer_directory(parent)?;
    let sftp = sess.transfer_sftp(cancel)?;
    let kind = sftp
        .lstat(Path::new(remote))
        .map_err(|e| format!("Inspect remote item {remote}: {e}"))?;
    if kind.perm.unwrap_or(0) & 0o170000 == 0o120000 {
        download_link(&sftp, Path::new(remote), destination, cancel)?;
        progress(0, 0);
        return Ok(0);
    }
    let total = kind.size.unwrap_or(0);
    let written = download_one(&sftp, remote, destination, cancel, false, |done| progress(done, total))?;
    progress(written, total);
    Ok(written)
}

fn download_one(
    sftp: &Sftp,
    remote: &str,
    local: &Path,
    cancel: &AtomicBool,
    overwrite: bool,
    progress: impl FnMut(u64),
) -> Result<u64, String> {
    if !overwrite {
        super::file_ops::ensure_destination_absent(local)?;
    } else if let Ok(meta) = std::fs::symlink_metadata(local) {
        if !meta.is_file() { return Err("Only regular files can be replaced".into()); }
    }
    let mut reader = sftp.open(Path::new(remote)).map_err(|e| e.to_string())?;
    let mut replacement = super::file_ops::LocalReplacement::new(local)?;
    let written =
        super::file_ops::copy_cancelled(&mut reader, &mut replacement.file, cancel, progress)?;
    if cancel.load(Ordering::Relaxed) {
        return Err("Cancelled".into());
    }
    #[cfg(unix)]
    if let Some(mode) = reader
        .stat()
        .map_err(|e| format!("Read remote file attributes: {e}"))?
        .perm
    {
        use std::os::unix::fs::PermissionsExt;
        replacement
            .file
            .set_permissions(std::fs::Permissions::from_mode(mode & 0o777))
            .map_err(|e| format!("Set local file permissions: {e}"))?;
    }
    if cancel.load(Ordering::Relaxed) { return Err("Cancelled".into()); }
    if overwrite { replacement.commit()?; } else { replacement.commit_new()?; }
    Ok(written)
}

pub fn upload_one(
    sftp: &Sftp,
    reader: &mut impl Read,
    remote: &str,
    cancel: &AtomicBool,
    progress: impl FnMut(u64),
) -> Result<u64, String> {
    upload_one_with_mode(sftp, reader, remote, cancel, None, true, progress)
}

fn upload_one_with_mode(
    sftp: &Sftp,
    reader: &mut impl Read,
    remote: &str,
    cancel: &AtomicBool,
    source_mode: Option<u32>,
    overwrite: bool,
    progress: impl FnMut(u64),
) -> Result<u64, String> {
    use ssh2::{OpenFlags, OpenType};
    let destination = Path::new(remote);
    let temp = destination
        .parent()
        .ok_or("No parent")?
        .join(format!(".weterm-{}.part", super::file_ops::unique_suffix()));
    let existing = sftp.lstat(destination).ok();
    if !overwrite && existing.is_some() { return Err(remote_destination_exists(destination)); }
    if existing
        .as_ref()
        .is_some_and(|s| s.perm.unwrap_or(0) & 0o170000 == 0o120000)
    {
        return Err("Refusing to replace a symbolic link. Open its target instead.".into());
    }
    if existing.as_ref().is_some_and(|item| !item.is_file()) {
        return Err("Only regular files can be replaced".into());
    }
    let temp_mode = 0o600;
    let mut writer = sftp
        .open_mode(
            &temp,
            OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUSIVE,
            temp_mode,
            OpenType::File,
        )
        .map_err(|e| e.to_string())?;
    let result = (|| {
        let written = super::file_ops::copy_cancelled(reader, &mut writer, cancel, progress)?;
        let final_mode = existing.as_ref().and_then(|stat| stat.perm)
            .or(source_mode).map(|mode| mode & 0o777);
        if let Some(mode) = final_mode {
            writer
                .setstat(ssh2::FileStat {
                    perm: Some(mode),
                    size: None,
                    uid: None,
                    gid: None,
                    atime: None,
                    mtime: None,
                })
                .map_err(|e| format!("Set file permissions: {e}"))?;
        }
        writer.close().map_err(|e| e.to_string())?;
        if cancel.load(Ordering::Relaxed) {
            return Err("Cancelled".into());
        }
        if overwrite {
            commit_remote_item(sftp, &temp, destination)?;
        } else {
            // Never fall back to the overwrite/backup path when a queued
            // upload collides with another writer at commit time.
            sftp.rename(&temp, destination, Some(ssh2::RenameFlags::empty()))
                .map_err(|e| format!("Commit new remote file {}: {e}", destination.display()))?;
        }
        Ok(written)
    })();
    drop(writer);
    if result.is_err() {
        let _ = sftp.unlink(&temp);
    }
    result
}

fn commit_remote_item(sftp: &Sftp, temp: &Path, destination: &Path) -> Result<(), String> {
    use ssh2::RenameFlags;
    if sftp
        .rename(
            temp,
            destination,
            Some(RenameFlags::OVERWRITE | RenameFlags::ATOMIC | RenameFlags::NATIVE),
        )
        .is_err()
    {
        // SFTP v3 servers (including OpenSSH) may reject overwrite flags.
        // Retain the old file under a recoverable name until the new file is committed.
        if let Ok(stat) = sftp.lstat(destination) {
            if !stat.is_file() && stat.perm.unwrap_or(0) & 0o170000 != 0o120000 {
                return Err("Destination is not a regular file".into());
            }
            let backup = destination.parent().ok_or("No parent")?.join(format!(
                ".weterm-{}.backup",
                super::file_ops::unique_suffix()
            ));
            sftp.rename(destination, &backup, Some(RenameFlags::empty()))
                .map_err(|e| format!("Preserve original: {e}"))?;
            if let Err(error) = sftp.rename(temp, destination, Some(RenameFlags::empty())) {
                return match sftp.rename(&backup, destination, Some(RenameFlags::empty())) {
                    Ok(()) => Err(format!("Commit failed; original restored: {error}")),
                    Err(restore) => Err(format!(
                        "Commit failed: {error}. Original retained at {} (restore: {restore})",
                        backup.display()
                    )),
                };
            }
            if let Err(error) = sftp.unlink(&backup) {
                eprintln!(
                    "File saved, but original backup could not be removed at {}: {error}",
                    backup.display()
                );
            }
        } else {
            sftp.rename(temp, destination, Some(RenameFlags::empty()))
                .map_err(|e| format!("Commit remote file: {e}"))?;
        }
    }
    Ok(())
}

fn upload_link(
    sftp: &Sftp,
    source: &Path,
    destination: &Path,
    cancel: &AtomicBool,
) -> Result<(), String> {
    if cancel.load(Ordering::Relaxed) {
        return Err("Cancelled".into());
    }
    let target =
        std::fs::read_link(source).map_err(|e| format!("Read link {}: {e}", source.display()))?;
    let temp = destination
        .parent()
        .ok_or("No parent")?
        .join(format!(".weterm-{}.part", super::file_ops::unique_suffix()));
    sftp.symlink(&target, &temp).map_err(|e| {
        format!(
            "Create remote link {} -> {}: {e}",
            destination.display(),
            target.display()
        )
    })?;
    let result = if cancel.load(Ordering::Relaxed) {
        Err("Cancelled".into())
    } else {
        commit_remote_item(sftp, &temp, destination)
    };
    if result.is_err() {
        let _ = sftp.unlink(&temp);
    }
    result
}

fn download_link(
    sftp: &Sftp,
    source: &Path,
    destination: &Path,
    cancel: &AtomicBool,
) -> Result<(), String> {
    if cancel.load(Ordering::Relaxed) {
        return Err("Cancelled".into());
    }
    let target = sftp
        .readlink(source)
        .map_err(|e| format!("Read remote link {}: {e}", source.display()))?;
    let parent = destination.parent().ok_or("No parent")?;
    local_transfer_directory(parent)?;
    let temp = parent.join(format!(".weterm-{}.part", super::file_ops::unique_suffix()));
    #[cfg(unix)]
    let link_result = std::os::unix::fs::symlink(&target, &temp);
    #[cfg(target_os = "windows")]
    let link_result = {
        // Windows requires a separate API for directory symlinks. Follow the
        // remote link only to choose the link type; the link itself keeps the
        // original target text. Broken links fall back to a file symlink.
        let target_is_dir = sftp.stat(source).map(|attr| attr.is_dir()).unwrap_or(false);
        let result = if target_is_dir {
            std::os::windows::fs::symlink_dir(&target, &temp)
        } else {
            std::os::windows::fs::symlink_file(&target, &temp)
        };
        result.map_err(|e| {
            format!(
                "Create local link {} (Windows requires Developer Mode or an elevated account to create symlinks): {e}",
                destination.display()
            )
        })
    };
    #[cfg(not(any(unix, target_os = "windows")))]
    let link_result = Err("Creating local links is unsupported on this platform".to_string());
    link_result.map_err(|e| format!("Create local link {}: {e}", destination.display()))?;
    let result = if cancel.load(Ordering::Relaxed) {
        Err("Cancelled".into())
    } else {
        super::file_ops::rename_noreplace(&temp, destination)
    };
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result
}

fn local_transfer_directory(path: &Path) -> Result<(), String> {
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if !meta.is_dir() {
            return Err(format!(
                "Destination is not a real directory: {}",
                path.display()
            ));
        }
    }
    std::fs::create_dir_all(path)
        .map_err(|e| format!("Create local directory {}: {e}", path.display()))
}

fn list_local_recursive(
    dir: &Path,
    cancel: &AtomicBool,
) -> Result<Vec<(std::path::PathBuf, bool, u64)>, String> {
    let mut result = Vec::new();
    for entry in std::fs::read_dir(dir).map_err(|e| format!("List {}: {e}", dir.display()))? {
        if cancel.load(Ordering::Relaxed) {
            return Err("Cancelled".into());
        }
        let entry = entry.map_err(|e| e.to_string())?;
        let meta = entry.metadata().map_err(|e| e.to_string())?;
        if !meta.is_dir() && !meta.is_file() && !meta.file_type().is_symlink() {
            return Err(format!("Unsupported file type: {}", entry.path().display()));
        }
        result.push((
            entry.path(),
            meta.is_dir(),
            if meta.file_type().is_symlink() {
                0
            } else {
                meta.len()
            },
        ));
        if meta.is_dir() {
            result.extend(list_local_recursive(&entry.path(), cancel)?);
        }
    }
    Ok(result)
}

struct Progress<'a> {
    app: &'a AppHandle,
    id: &'a str,
    total: u64,
    start: Instant,
    last: Instant,
}
impl<'a> Progress<'a> {
    fn new(app: &'a AppHandle, id: &'a str, total: u64) -> Self {
        let mut p = Self {
            app,
            id,
            total,
            start: Instant::now(),
            last: Instant::now(),
        };
        p.update(0, true);
        p
    }
    fn update(&mut self, written: u64, force: bool) {
        if !force && self.last.elapsed() < Duration::from_millis(250) {
            return;
        }
        let speed = written as f64 / self.start.elapsed().as_secs_f64().max(0.001);
        let eta = if speed > 0.0 {
            (self.total.saturating_sub(written) as f64 / speed) as u64
        } else {
            0
        };
        let _ = self.app.emit("transfer-progress", serde_json::json!({"id": self.id, "written": written, "total": self.total, "speed": speed as u64, "eta": eta}));
        self.last = Instant::now();
    }
}

enum CommandFailure {
    Status(String),
    Transport(String),
}

fn preview_output(text: &str) -> String {
    const MAX: usize = 4096;
    if text.len() <= MAX {
        return text.to_string();
    }
    let mut end = MAX;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &text[..end])
}

fn trim_trailing_slashes(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() && path.starts_with('/') {
        "/"
    } else {
        trimmed
    }
}

fn run_command(session: &Session, command: &str) -> Result<String, CommandFailure> {
    const EXEC_TOTAL_TIMEOUT: Duration = Duration::from_secs(60);
    const EXEC_OUTPUT_LIMIT: usize = 4 * 1024 * 1024;
    session.set_timeout(EXEC_TIMEOUT_MS);
    let result = (|| {
        let mut channel = session
            .channel_session()
            .map_err(|e| CommandFailure::Transport(e.to_string()))?;
        channel
            .handle_extended_data(ssh2::ExtendedData::Merge)
            .map_err(|e| CommandFailure::Transport(e.to_string()))?;
        channel
            .exec(command)
            .map_err(|e| CommandFailure::Transport(e.to_string()))?;
        session.set_blocking(false);
        let deadline = Instant::now() + EXEC_TOTAL_TIMEOUT;
        let mut output = Vec::new();
        let mut buf = [0u8; 8192];
        let mut eof = false;
        let poll_result: Result<(), CommandFailure> = 'poll: loop {
            if Instant::now() >= deadline {
                break Err(CommandFailure::Transport(format!(
                    "Command timed out after {} seconds",
                    EXEC_TOTAL_TIMEOUT.as_secs()
                )));
            }
            let mut progressed = false;
            loop {
                match channel.read(&mut buf) {
                    Ok(0) => {
                        eof = true;
                        progressed = true;
                        break;
                    }
                    Ok(n) => {
                        if output.len() + n > EXEC_OUTPUT_LIMIT {
                            break 'poll Err(CommandFailure::Transport(format!(
                                "Command output exceeded {} MiB limit",
                                EXEC_OUTPUT_LIMIT / (1024 * 1024)
                            )));
                        }
                        output.extend_from_slice(&buf[..n]);
                        progressed = true;
                    }
                    Err(ref e)
                        if matches!(
                            e.kind(),
                            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                        ) =>
                    {
                        break;
                    }
                    Err(e) => {
                        break 'poll Err(CommandFailure::Transport(format!(
                            "Read command output: {e}"
                        )));
                    }
                }
            }
            if eof {
                match channel.wait_close() {
                    Ok(()) => break Ok(()),
                    Err(error) => {
                        let io_error: std::io::Error = error.into();
                        if matches!(
                            io_error.kind(),
                            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                        ) {
                            // Channel close is still in flight; keep polling.
                        } else {
                            break Err(CommandFailure::Transport(format!(
                                "Wait for command: {io_error}"
                            )));
                        }
                    }
                }
            }
            if !progressed {
                std::thread::sleep(Duration::from_millis(10));
            }
        };
        session.set_blocking(true);
        poll_result?;
        let status = channel
            .exit_status()
            .map_err(|e| CommandFailure::Transport(format!("Read command status: {e}")))?;
        let output = String::from_utf8_lossy(&output).into_owned();
        if status != 0 {
            return Err(CommandFailure::Status(format!(
                "Command failed ({status}): {}",
                preview_output(output.trim())
            )));
        }
        Ok(output)
    })();
    session.set_blocking(true);
    session.set_timeout(SSH_TIMEOUT_MS);
    result
}

fn decode_utf8(pending: &mut Vec<u8>, eof: bool) -> String {
    let mut out = String::new();
    let mut offset = 0;
    while offset < pending.len() {
        match std::str::from_utf8(&pending[offset..]) {
            Ok(text) => {
                out.push_str(text);
                offset = pending.len();
            }
            Err(error) => {
                let end = offset + error.valid_up_to();
                out.push_str(std::str::from_utf8(&pending[offset..end]).expect("valid prefix"));
                offset = end;
                if let Some(len) = error.error_len() {
                    out.push('\u{fffd}');
                    offset += len;
                } else if eof {
                    out.push('\u{fffd}');
                    offset = pending.len();
                } else {
                    break;
                }
            }
        }
    }
    pending.drain(..offset);
    out
}

impl SshManager {
    pub fn new() -> Self {
        SshManager {
            connections: HashMap::new(),
        }
    }

    pub fn create_connection(
        host: &str,
        port: u16,
        username: &str,
        password: Option<&str>,
        key_path: Option<&str>,
        route: &SshRoute,
    ) -> Result<ManagedConnection, String> {
        let session = open_authenticated_session(host, port, username, password, key_path, route)?;
        let mut conn = ManagedConnection {
            session,
            channel: None,
            pending_utf8: Vec::new(),
            pending_error: None,
        };
        conn.start_shell()?;
        Ok(conn)
    }

    pub fn add(&mut self, id: &str, conn: ManagedConnection) {
        self.connections
            .insert(id.into(), Arc::new(Mutex::new(conn)));
    }

    pub fn disconnect(&mut self, id: &str) -> Result<(), String> {
        self.connections.remove(id);
        Ok(())
    }

    pub fn get(&self, id: &str) -> Result<Arc<Mutex<ManagedConnection>>, String> {
        self.connections
            .get(id)
            .cloned()
            .ok_or_else(|| "SSH session is disconnected".into())
    }
}

fn download_tree(
    sess: &SftpSession,
    remote_dir: &str,
    local_dir: &str,
    cancel: &AtomicBool,
    mut progress: impl FnMut(u64, u64),
) -> Result<u64, String> {
    let destination = Path::new(local_dir);
    super::file_ops::ensure_destination_absent(destination)?;
    let parent = destination.parent().ok_or("Download destination has no parent")?;
    local_transfer_directory(parent)?;
    // Own the staging directory before putting anything in it. Only clean
    // up our own subtree if a download fails or the final name is taken.
    let staging = parent.join(format!(".weterm-{}.part", super::file_ops::unique_suffix()));
    std::fs::create_dir(&staging).map_err(|e| format!("Create staging directory: {e}"))?;
    let payload = staging.join("payload");
    let result = (|| {
        let path = payload.to_str().ok_or("Invalid staging path")?;
        let written = download_tree_into(sess, remote_dir, path, cancel, &mut progress)?;
        if cancel.load(Ordering::Relaxed) { return Err("Cancelled".into()); }
        super::file_ops::rename_noreplace(&payload, destination)
            .map_err(|error| format!("Commit download to {}: {error}", destination.display()))?;
        Ok(written)
    })();
    super::file_ops::remove_local_item(&staging);
    result
}

fn download_tree_into(
    sess: &SftpSession,
    remote_dir: &str,
    local_dir: &str,
    cancel: &AtomicBool,
    mut progress: impl FnMut(u64, u64),
) -> Result<u64, String> {
    let remote_dir = trim_trailing_slashes(remote_dir);
    let local_dir = trim_trailing_slashes(local_dir);
    let sftp = sess.transfer_sftp(cancel)?;
    if sftp
        .lstat(Path::new(remote_dir))
        .map_err(|e| format!("Inspect remote directory {remote_dir}: {e}"))?
        .perm
        .unwrap_or(0)
        & 0o170000
        == 0o120000
    {
        download_link(&sftp, Path::new(remote_dir), Path::new(local_dir), cancel)?;
        progress(0, 0);
        return Ok(0);
    }
    let files = super::sftp_manager::do_list_files_recursive(&sftp, remote_dir, cancel)?;
    let total = files
        .iter()
        .filter(|f| !f.is_dir)
        .map(|f| f.size.max(0) as u64)
        .sum();
    local_transfer_directory(Path::new(local_dir))?;
    let mut written = 0;
    for file in files {
        if cancel.load(Ordering::Relaxed) {
            return Err("Cancelled".into());
        }
        let rel = super::file_ops::relative_path(Path::new(remote_dir), Path::new(&file.path))?;
        let destination = Path::new(local_dir).join(rel);
        if file.is_dir {
            local_transfer_directory(&destination)?;
        } else if file.permissions.starts_with('l') {
            download_link(&sftp, Path::new(&file.path), &destination, cancel)?;
        } else {
            written += download_one(
                &sftp,
                &file.path,
                &destination,
                cancel,
                false,
                |n| progress(written + n, total),
            )?;
        }
    }
    progress(written, total);
    Ok(written)
}

fn ensure_remote_transfer_directory(sftp: &Sftp, path: &Path) -> Result<(), String> {
    let path_text = path.to_string_lossy();
    if path_text == "/" || path_text == "." || path_text.is_empty() {
        return Ok(());
    }
    if let Ok(stat) = sftp.lstat(path) {
        if stat.perm.unwrap_or(0) & 0o170000 == 0o120000 {
            return Err(format!("Refusing to upload through remote symbolic link: {}", path.display()));
        }
        if stat.is_dir() {
            return Ok(());
        }
        return Err(format!("Remote destination is not a directory: {}", path.display()));
    }
    if let Some(parent) = path.parent() {
        if parent != path {
            ensure_remote_transfer_directory(sftp, parent)?;
        }
    }
    if sftp.mkdir(path, 0o755).is_err() {
        let stat = sftp
            .lstat(path)
            .map_err(|e| format!("Create remote directory {}: {e}", path.display()))?;
        if stat.perm.unwrap_or(0) & 0o170000 == 0o120000 {
            return Err(format!("Refusing to upload through remote symbolic link: {}", path.display()));
        }
        if !stat.is_dir() {
            return Err(format!("Remote destination is not a directory: {}", path.display()));
        }
    }
    Ok(())
}

fn remote_destination_exists(path: &Path) -> String {
    format!("Remote destination already exists: {}", path.display())
}

/// Create a new top-level upload directory. The `mkdir` request is the
/// exclusive claim: a concurrent writer that creates the same path wins
/// atomically and this upload fails instead of merging into its files.
fn create_remote_upload_root(sftp: &Sftp, path: &Path) -> Result<(), String> {
    let path_text = path.to_string_lossy();
    if path_text == "/" || path_text == "." || path_text.is_empty() {
        return Err(remote_destination_exists(path));
    }
    if sftp.lstat(path).is_ok() {
        return Err(remote_destination_exists(path));
    }
    if let Some(parent) = path.parent() {
        if parent != path {
            ensure_remote_transfer_directory(sftp, parent)?;
        }
    }
    if let Err(error) = sftp.mkdir(path, 0o755) {
        if sftp.lstat(path).is_ok() {
            return Err(remote_destination_exists(path));
        }
        return Err(format!("Create remote directory {}: {error}", path.display()));
    }
    Ok(())
}

fn upload_tree(
    sess: &SftpSession,
    local_dir: &str,
    remote_dir: &str,
    cancel: &AtomicBool,
    progress: impl FnMut(u64, u64),
) -> Result<u64, String> {
    upload_tree_inner(sess, local_dir, remote_dir, false, cancel, progress)
}

/// Recursive folder upload that refuses to merge into an existing top-level
/// remote path.
fn upload_tree_new(
    sess: &SftpSession,
    local_dir: &str,
    remote_dir: &str,
    cancel: &AtomicBool,
    progress: impl FnMut(u64, u64),
) -> Result<u64, String> {
    upload_tree_inner(sess, local_dir, remote_dir, true, cancel, progress)
}

fn upload_tree_inner(
    sess: &SftpSession,
    local_dir: &str,
    remote_dir: &str,
    exclusive_root: bool,
    cancel: &AtomicBool,
    mut progress: impl FnMut(u64, u64),
) -> Result<u64, String> {
    let local_dir = trim_trailing_slashes(local_dir);
    let remote_dir = trim_trailing_slashes(remote_dir);
    let sftp = sess.transfer_sftp(cancel)?;
    let local_is_symlink = std::fs::symlink_metadata(local_dir)
        .map_err(|e| format!("Inspect local directory {local_dir}: {e}"))?
        .file_type()
        .is_symlink();
    if local_is_symlink {
        if exclusive_root {
            upload_new_link(&sftp, Path::new(local_dir), Path::new(remote_dir), cancel)?;
        } else {
            upload_link(&sftp, Path::new(local_dir), Path::new(remote_dir), cancel)?;
        }
        progress(0, 0);
        return Ok(0);
    }
    let files = list_local_recursive(Path::new(local_dir), cancel)?;
    let total = files
        .iter()
        .filter(|(_, dir, _)| !dir)
        .map(|(_, _, size)| size)
        .sum();
    if exclusive_root {
        create_remote_upload_root(&sftp, Path::new(remote_dir))?;
    } else {
        ensure_remote_transfer_directory(&sftp, Path::new(remote_dir))?;
    }
    let mut written = 0;
    for (path, is_dir, _) in files {
        if cancel.load(Ordering::Relaxed) {
            return Err("Cancelled".into());
        }
        let rel = super::file_ops::relative_path(Path::new(local_dir), &path)?;
        let destination = Path::new(remote_dir).join(rel);
        let destination = destination.to_str().ok_or("Invalid path")?;
        if is_dir {
            if exclusive_root {
                create_remote_upload_root(&sftp, Path::new(destination))?;
            } else {
                ensure_remote_transfer_directory(&sftp, Path::new(destination))?;
            }
        } else if std::fs::symlink_metadata(&path)
            .map_err(|e| format!("Inspect {}: {e}", path.display()))?
            .file_type()
            .is_symlink()
        {
            if exclusive_root {
                upload_new_link(&sftp, &path, Path::new(destination), cancel)?;
            } else {
                upload_link(&sftp, &path, Path::new(destination), cancel)?;
            }
        } else {
            let mut reader = std::fs::File::open(&path)
                .map_err(|e| format!("Open local file {}: {e}", path.display()))?;
            written += upload_one_with_mode(
                &sftp,
                &mut reader,
                destination,
                cancel,
                local_file_mode(&std::fs::metadata(&path).map_err(|e| e.to_string())?),
                !exclusive_root,
                |n| progress(written + n, total),
            )
            .map_err(|e| format!("Upload {} -> {destination}: {e}", path.display()))?;
        }
    }
    progress(written, total);
    Ok(written)
}

fn upload_new_link(
    sftp: &Sftp,
    source: &Path,
    destination: &Path,
    cancel: &AtomicBool,
) -> Result<(), String> {
    if cancel.load(Ordering::Relaxed) {
        return Err("Cancelled".into());
    }
    let target =
        std::fs::read_link(source).map_err(|e| format!("Read link {}: {e}", source.display()))?;
    if let Err(error) = sftp.symlink(&target, destination) {
        if sftp.lstat(destination).is_ok() {
            return Err(remote_destination_exists(destination));
        }
        return Err(format!(
            "Create remote link {} -> {}: {error}",
            destination.display(),
            target.display()
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn utf8_survives_every_packet_boundary() {
        let text = "中文🙂 terminal\r\n";
        for split in 0..text.len() {
            let mut pending = text.as_bytes()[..split].to_vec();
            let first = decode_utf8(&mut pending, false);
            pending.extend_from_slice(&text.as_bytes()[split..]);
            assert_eq!(first + &decode_utf8(&mut pending, true), text);
            assert!(pending.is_empty());
        }
    }
    #[test]
    fn recursive_listing_keeps_empty_dirs_and_does_not_follow_symlink_loops() {
        let dir = std::env::temp_dir().join(super::super::file_ops::unique_suffix());
        std::fs::create_dir_all(dir.join("empty")).unwrap();
        std::fs::write(dir.join("data"), "abc").unwrap();
        let token = AtomicBool::new(false);
        let files = list_local_recursive(&dir, &token).unwrap();
        assert_eq!(files.len(), 2);
        assert!(files.iter().any(|(_, is_dir, _)| *is_dir));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&dir, dir.join("loop")).unwrap();
            assert_eq!(list_local_recursive(&dir, &token).unwrap().len(), 3);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[cfg(all(test, target_os = "macos"))]
mod integration_tests {
    use super::*;

    fn trust_loopback_fixture(port: u16) {
        let manager = HostKeyTrustManager::default();
        let probe = manager.probe("127.0.0.1", port, &SshRoute::Direct).expect("probe isolated sshd");
        if !probe.known {
            manager
                .confirm(probe.challenge_id.as_deref().expect("challenge id"), true)
                .expect("explicitly trust isolated fixture key");
        }
    }

    #[test]
    #[ignore = "requires isolated loopback SSH fixture"]
    fn host_key_confirmation_rejection_acceptance_and_rotation() {
        let port = std::env::var("WETERM_TEST_SSH_PORT")
            .unwrap()
            .parse::<u16>()
            .unwrap();
        let data_dir = std::env::var("WETERM_DATA_DIR").unwrap();
        std::fs::create_dir_all(&data_dir).unwrap();
        let path = known_hosts_path().unwrap();
        let original = std::fs::read(&path).ok();
        let _ = std::fs::remove_file(&path);
        let manager = HostKeyTrustManager::default();

        let first = manager.probe("127.0.0.1", port, &SshRoute::Direct).unwrap();
        assert!(!first.known);
        assert_eq!(first.host, "127.0.0.1");
        assert!(first.key_type != "Unknown");
        assert!(first.fingerprint.starts_with("SHA256:"));
        assert!(!first.fingerprint.ends_with('='));
        let rejected_id = first.challenge_id.as_deref().unwrap();
        // Rejecting/closing the prompt drops the pending session without writing.
        manager.confirm(rejected_id, false).unwrap();
        assert!(!path.exists(), "declining trust must not write known_hosts");
        let key = std::env::var("WETERM_TEST_SSH_KEY").unwrap();
        let user = std::env::var("USER").unwrap();
        let rejected = SftpSession::connect("127.0.0.1", port, &user, None, Some(&key), &SshRoute::Direct)
            .err()
            .expect("untrusted host key must block authentication");
        assert!(rejected.contains("not been explicitly trusted"), "{rejected}");
        assert!(!path.exists(), "authentication path must not auto-trust");

        let second = manager.probe("127.0.0.1", port, &SshRoute::Direct).unwrap();
        assert!(!second.known);
        manager
            .confirm(second.challenge_id.as_deref().unwrap(), true)
            .unwrap();
        assert!(path.exists(), "only affirmative confirmation persists the key");
        assert!(manager.probe("127.0.0.1", port, &SshRoute::Direct).unwrap().known);

        // A syntactically valid but different key blob for the same endpoint
        // must continue to fail closed, and the original record is restored.
        let saved = std::fs::read_to_string(&path).unwrap();
        let mut changed = false;
        let rotated = saved
            .lines()
            .map(|line| {
                let mut fields: Vec<String> = line.split_whitespace().map(str::to_string).collect();
                if !changed && fields.len() >= 3 {
                    let mut key_blob = fields[2].as_bytes().to_vec();
                    if let Some(first) = key_blob.first_mut() {
                        *first = if *first == b'A' { b'B' } else { b'A' };
                        fields[2] = String::from_utf8(key_blob).unwrap();
                        changed = true;
                    }
                }
                fields.join(" ")
            })
            .collect::<Vec<_>>()
            .join("\n") + "\n";
        assert!(changed, "known_hosts record should contain a key blob");
        std::fs::write(&path, rotated).unwrap();
        let err = manager.probe("127.0.0.1", port, &SshRoute::Direct).unwrap_err();
        assert!(err.contains("does not match the saved key"), "{err}");
        std::fs::write(&path, saved).unwrap();
        if let Some(bytes) = original {
            std::fs::write(&path, bytes).unwrap();
        } else {
            let _ = std::fs::remove_file(&path);
        }
    }

    #[cfg(target_os = "macos")]
    struct NativePromiseFixture {
        session: Arc<SftpSession>,
        remote_path: String,
        is_dir: bool,
        cancel: AtomicBool,
    }

    #[cfg(target_os = "macos")]
    unsafe extern "C" fn write_native_fixture_promise(
        context: *mut std::ffi::c_void,
        destination: *const std::ffi::c_char,
        error: *mut std::ffi::c_char,
        capacity: usize,
    ) -> i32 {
        let result = (|| {
            let context = &*(context as *const NativePromiseFixture);
            let destination = std::ffi::CStr::from_ptr(destination)
                .to_str()
                .map_err(|e| e.to_string())?;
            download_new_destination(
                &context.session,
                &context.remote_path,
                destination,
                context.is_dir,
                &context.cancel,
                |_, _| {},
            )
            .map(|_| ())
        })();
        match result {
            Ok(()) => 0,
            Err(message) => {
                if !error.is_null() && capacity > 0 {
                    let bytes = message.as_bytes();
                    let count = bytes.len().min(capacity - 1);
                    std::ptr::copy_nonoverlapping(bytes.as_ptr(), error as *mut u8, count);
                    *error.add(count) = 0;
                }
                -1
            }
        }
    }

    #[cfg(target_os = "macos")]
    unsafe extern "C" fn release_native_fixture_promise(context: *mut std::ffi::c_void) {
        if !context.is_null() {
            drop(Box::from_raw(context as *mut NativePromiseFixture));
        }
    }

    #[cfg(all(test, target_os = "macos"))]
    #[test]
    #[ignore = "requires the isolated loopback SSH fixture documented in tests/README.md"]
    fn appkit_file_promises_download_real_sftp_items_to_supplied_folder() {
        use std::ffi::CString;
        let port = std::env::var("WETERM_TEST_SSH_PORT").unwrap().parse::<u16>().unwrap();
        trust_loopback_fixture(port);
        let key = std::env::var("WETERM_TEST_SSH_KEY").unwrap();
        let user = std::env::var("USER").unwrap();
        let session = Arc::new(SftpSession::connect("127.0.0.1", port, &user, None, Some(&key), &SshRoute::Direct).unwrap());
        let root = std::env::temp_dir().join(format!("weterm-promise-{}", super::super::file_ops::unique_suffix()));
        let remote_root = root.join("remote");
        std::fs::create_dir_all(remote_root.join("nested/empty")).unwrap();
        std::fs::write(remote_root.join("payload.bin"), vec![91u8; 1024 * 1024 + 17]).unwrap();
        std::fs::write(remote_root.join("nested/readme.txt"), b"from isolated SFTP").unwrap();
        let drop_target = root.join("Finder Chosen Documents");
        std::fs::create_dir_all(&drop_target).unwrap();

        for (remote_path, name, delivered_name, is_dir) in [
            (remote_root.join("payload.bin"), "payload.bin", "renamed by Finder.bin", false),
            (remote_root.clone(), "remote folder", "Promised Folder", true),
        ] {
            let name_c = CString::new(name).unwrap();
            let context = Box::new(NativePromiseFixture {
                session: session.clone(),
                remote_path: remote_path.to_string_lossy().into_owned(),
                is_dir,
                cancel: AtomicBool::new(false),
            });
            let item = super::super::NativePromiseItem {
                name: name_c.as_ptr(),
                is_directory: i32::from(is_dir),
                context: Box::into_raw(context) as *mut std::ffi::c_void,
                write: Some(write_native_fixture_promise),
                release: Some(release_native_fixture_promise),
            };
            let delivered_url = drop_target.join(delivered_name);
            let dir_c = CString::new(delivered_url.to_str().unwrap()).unwrap();
            let mut error = vec![0i8; 2048];
            let result = unsafe {
                super::super::weterm_test_write_file_promise(
                    dir_c.as_ptr(), &item, error.as_mut_ptr(), error.len(),
                )
            };
            assert_eq!(result, 1, "{}", unsafe { std::ffi::CStr::from_ptr(error.as_ptr()).to_string_lossy() });
        }
        assert_eq!(std::fs::read(drop_target.join("renamed by Finder.bin")).unwrap(), vec![91u8; 1024 * 1024 + 17]);
        assert_eq!(std::fs::read(drop_target.join("Promised Folder/nested/readme.txt")).unwrap(), b"from isolated SFTP");
        assert!(drop_target.join("Promised Folder/nested/empty").is_dir());
        assert!(!drop_target.join("payload.bin").exists());
        assert!(!drop_target.join("remote folder").exists());
        assert!(!root.join("Desktop/payload.bin").exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    #[ignore = "requires isolated loopback SSH"]
    fn directory_transfer_matrix() {
        use std::os::unix::fs::PermissionsExt;
        let port = std::env::var("WETERM_TEST_SSH_PORT")
            .unwrap()
            .parse()
            .unwrap();
        let key = std::env::var("WETERM_TEST_SSH_KEY").unwrap();
        assert!(std::env::var("WETERM_DATA_DIR").is_ok());
        trust_loopback_fixture(port);
        let user = std::env::var("USER").unwrap();
        let (first, second) =
            SftpSession::connect_pair("127.0.0.1", port, &user, None, Some(&key), &SshRoute::Direct)
                .unwrap();
        let root = std::env::temp_dir().join(format!(
            "weterm-matrix-{}",
            super::super::file_ops::unique_suffix()
        ));
        let src = root.join("source");
        let remote = root.join("remote");
        let local = root.join("download");
        let peer = root.join("peer");
        std::fs::create_dir_all(src.join("中文 空目录/nested")).unwrap();
        std::fs::write(src.join("zero"), b"").unwrap();
        let data = vec![123u8; 3 * 1024 * 1024];
        std::fs::write(src.join("binary ' file"), &data).unwrap();
        std::fs::write(src.join(".hidden"), "中文🚀").unwrap();
        std::fs::create_dir_all(src.join("node_modules/.bin")).unwrap();
        std::fs::create_dir_all(src.join("node_modules/jsesc/bin")).unwrap();
        std::fs::write(
            src.join("node_modules/jsesc/bin/jsesc"),
            "#!/bin/sh\nexit 0\n",
        )
        .unwrap();
        std::fs::set_permissions(
            src.join("node_modules/jsesc/bin/jsesc"),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        std::os::unix::fs::symlink("../jsesc/bin/jsesc", src.join("node_modules/.bin/jsesc"))
            .unwrap();
        std::os::unix::fs::symlink(".", src.join("loop")).unwrap();
        std::os::unix::fs::symlink("missing-target", src.join("broken-link")).unwrap();
        std::os::unix::fs::symlink("/nonexistent/weterm-test-target", src.join("absolute-link"))
            .unwrap();
        std::fs::set_permissions(
            src.join("node_modules/jsesc/bin/jsesc"),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        let no = AtomicBool::new(false);
        upload_tree(
            &first,
            src.to_str().unwrap(),
            remote.to_str().unwrap(),
            &no,
            |_, _| {},
        )
        .unwrap();
        download_tree(
            &first,
            remote.to_str().unwrap(),
            local.to_str().unwrap(),
            &no,
            |_, _| {},
        )
        .unwrap();
        // A new folder upload must not merge into an existing top-level
        // destination or replace its files.
        let collision_source = root.join("collision-source");
        std::fs::create_dir_all(&collision_source).unwrap();
        std::fs::write(collision_source.join("zero"), b"must not replace").unwrap();
        std::fs::write(collision_source.join("must-not-appear"), b"new").unwrap();
        let collision = upload_tree_new(
            &first,
            collision_source.to_str().unwrap(),
            remote.to_str().unwrap(),
            &no,
            |_, _| {},
        )
        .unwrap_err();
        assert!(collision.contains("already exists"), "{collision}");
        assert_eq!(std::fs::read(remote.join("zero")).unwrap(), b"");
        assert!(!remote.join("must-not-appear").exists());

        // The same recursive transfer engine must honor the exact native
        // file-promise destination (not Desktop or a remembered folder).
        let non_desktop_drop = root.join("User Chosen Documents");
        std::fs::create_dir_all(&non_desktop_drop).unwrap();
        let promised_file = non_desktop_drop.join("renamed by Finder.bin");
        download_new_destination(
            &first,
            remote.join("binary ' file").to_str().unwrap(),
            promised_file.to_str().unwrap(),
            false,
            &no,
            |_, _| {},
        )
        .unwrap();
        assert_eq!(std::fs::read(&promised_file).unwrap(), data);
        assert!(!root.join("Desktop").exists(), "drop must not be redirected to Desktop");

        let promised_folder = non_desktop_drop.join("Promised Folder");
        download_new_destination(
            &first,
            remote.to_str().unwrap(),
            promised_folder.to_str().unwrap(),
            true,
            &no,
            |_, _| {},
        )
        .unwrap();
        assert_eq!(std::fs::read(promised_folder.join("binary ' file")).unwrap(), data);
        assert!(promised_folder.join("中文 空目录/nested").is_dir());

        let collision = non_desktop_drop.join("keep-existing.txt");
        std::fs::write(&collision, b"existing target").unwrap();
        assert!(download_new_destination(
            &first,
            remote.join("binary ' file").to_str().unwrap(),
            collision.to_str().unwrap(),
            false,
            &no,
            |_, _| {},
        )
        .unwrap_err()
        .contains("already exists"));
        assert_eq!(std::fs::read(&collision).unwrap(), b"existing target");

        // Force a mid-folder failure after at least one valid entry has been
        // downloaded. Transactional directory download must remove staging.
        let partial_remote = root.join("partial-source");
        std::fs::create_dir_all(&partial_remote).unwrap();
        std::fs::write(partial_remote.join("a-readable"), b"first item").unwrap();
        let denied_file = partial_remote.join("z-unreadable");
        std::fs::write(&denied_file, b"permission denied").unwrap();
        std::fs::set_permissions(&denied_file, std::fs::Permissions::from_mode(0o000)).unwrap();
        let partial_final = non_desktop_drop.join("must-not-appear");
        let partial_result = download_new_destination(
            &first,
            partial_remote.to_str().unwrap(),
            partial_final.to_str().unwrap(),
            true,
            &no,
            |_, _| {},
        );
        std::fs::set_permissions(&denied_file, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(partial_result.is_err(), "unreadable remote child should fail the folder promise");
        assert!(!partial_final.exists(), "failed recursive download must not publish a partial folder");
        assert!(std::fs::read_dir(&non_desktop_drop).unwrap().all(|entry| {
            !entry.unwrap().file_name().to_string_lossy().starts_with(".weterm-")
        }), "failed recursive download must clean its staging path");

        // Same relay engine used for cross-server transfers, with independent SSH connections.
        upload_tree(
            &second,
            local.to_str().unwrap(),
            peer.to_str().unwrap(),
            &no,
            |_, _| {},
        )
        .unwrap();
        for dir in [&remote, &local, &peer] {
            assert_eq!(
                std::fs::metadata(dir.join("node_modules/jsesc/bin/jsesc"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o755
            );
            assert_eq!(
                std::fs::read_link(dir.join("node_modules/.bin/jsesc")).unwrap(),
                Path::new("../jsesc/bin/jsesc")
            );
            assert_eq!(
                std::fs::read_link(dir.join("loop")).unwrap(),
                Path::new(".")
            );
            assert_eq!(
                std::fs::read_link(dir.join("broken-link")).unwrap(),
                Path::new("missing-target")
            );
            assert_eq!(
                std::fs::read_link(dir.join("absolute-link")).unwrap(),
                Path::new("/nonexistent/weterm-test-target")
            );
            assert_eq!(
                std::fs::read(dir.join("node_modules/.bin/jsesc")).unwrap(),
                b"#!/bin/sh\nexit 0\n"
            );
            assert!(dir.join("中文 空目录/nested").is_dir());
            assert_eq!(std::fs::read(dir.join("binary ' file")).unwrap(), data);
            assert_eq!(std::fs::read(dir.join("zero")).unwrap(), b"");
            assert_eq!(
                std::fs::read_to_string(dir.join(".hidden")).unwrap(),
                "中文🚀"
            );
        }
        // Explicit upload replacement never follows links. New downloads cannot replace them.
        let source_link = src.join("node_modules/.bin/jsesc");
        let remote_link = remote.join("node_modules/.bin/jsesc");
        let local_link = local.join("node_modules/.bin/jsesc");
        let token = AtomicBool::new(false);
        {
            let sf = first.sftp().unwrap();
            upload_link(&sf, &source_link, &remote_link, &token).unwrap();
            assert!(download_link(&sf, &remote_link, &local_link, &token).is_err());
            let cancelled = AtomicBool::new(true);
            assert!(upload_link(&sf, &src.join("broken-link"), &remote_link, &cancelled).is_err());
            assert_eq!(
                std::fs::read_link(&remote_link).unwrap(),
                Path::new("../jsesc/bin/jsesc")
            );
            assert!(download_link(&sf, &remote_link, &local_link, &cancelled).is_err());
            assert_eq!(
                std::fs::read_link(&local_link).unwrap(),
                Path::new("../jsesc/bin/jsesc")
            );
        }
        // Existing directory links cannot redirect a recursive transfer outside its destination.
        let protected = root.join("protected");
        std::fs::create_dir(&protected).unwrap();
        std::fs::create_dir(src.join("blocked-dir")).unwrap();
        std::fs::write(src.join("blocked-dir/never-write"), b"payload").unwrap();
        std::os::unix::fs::symlink(&protected, remote.join("blocked-dir")).unwrap();
        assert!(upload_tree(
            &first,
            src.to_str().unwrap(),
            remote.to_str().unwrap(),
            &no,
            |_, _| {}
        )
        .is_err());
        assert!(!protected.join("never-write").exists());
        std::fs::remove_file(remote.join("blocked-dir")).unwrap();
        std::fs::create_dir(remote.join("blocked-dir")).unwrap();
        std::fs::write(remote.join("blocked-dir/never-write"), b"payload").unwrap();
        let linked_destination = root.join("linked-destination");
        std::os::unix::fs::symlink(&protected, &linked_destination).unwrap();
        assert!(download_tree(
            &first,
            remote.to_str().unwrap(),
            linked_destination.to_str().unwrap(),
            &no,
            |_, _| {}
        )
        .is_err());
        assert!(!protected.join("never-write").exists());
        std::fs::remove_file(linked_destination).unwrap();
        let empty = root.join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        upload_tree(
            &first,
            empty.to_str().unwrap(),
            root.join("empty-remote").to_str().unwrap(),
            &no,
            |_, _| {},
        )
        .unwrap();
        download_tree(
            &first,
            root.join("empty-remote").to_str().unwrap(),
            root.join("empty-local").to_str().unwrap(),
            &no,
            |_, _| {},
        )
        .unwrap();
        assert!(root.join("empty-local").is_dir());
        let denied = root.join("denied");
        std::fs::create_dir(&denied).unwrap();
        std::fs::set_permissions(&denied, std::fs::Permissions::from_mode(0o500)).unwrap();
        assert!(upload_tree(
            &first,
            src.to_str().unwrap(),
            denied.to_str().unwrap(),
            &no,
            |_, _| {}
        )
        .is_err());
        std::fs::set_permissions(&denied, std::fs::Permissions::from_mode(0o700)).unwrap();
        let cancel = AtomicBool::new(true);
        let held = first.sftp().unwrap();
        assert!(first.transfer_sftp(&cancel).is_err()); // cancellation must not wait for busy transfer
        std::os::unix::fs::symlink(&remote, root.join("linked-directory")).unwrap();
        let listing =
            super::super::sftp_manager::do_list_files(&held, root.to_str().unwrap()).unwrap();
        assert!(listing
            .iter()
            .any(|f| f.name == "linked-directory" && f.is_dir));
        assert!(super::super::sftp_manager::do_list_files(
            &held,
            root.join("missing").to_str().unwrap()
        )
        .is_err());
        drop(held);
        first
            .session
            .disconnect(None, "test disconnect", None)
            .unwrap();
        assert!(super::super::sftp_manager::do_list_files(
            &first.sftp().unwrap(),
            remote.to_str().unwrap()
        )
        .is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    #[ignore = "requires isolated loopback SSH"]
    fn concurrent_sftp_browse_and_commands() {
        let port = std::env::var("WETERM_TEST_SSH_PORT")
            .unwrap()
            .parse()
            .unwrap();
        let key = std::env::var("WETERM_TEST_SSH_KEY").unwrap();
        assert!(std::env::var("WETERM_DATA_DIR").is_ok());
        trust_loopback_fixture(port);
        let sess = Arc::new(
            SftpSession::connect(
                "127.0.0.1",
                port,
                &std::env::var("USER").unwrap(),
                None,
                Some(&key),
                &SshRoute::Direct,
            )
            .unwrap(),
        );
        let barrier = Arc::new(std::sync::Barrier::new(16));
        let workers: Vec<_> = (0..16)
            .map(|worker| {
                let sess = sess.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    for _ in 0..20 {
                        if worker % 4 == 0 {
                            assert_eq!(sess.execute("printf ok").unwrap(), "ok");
                        } else {
                            let sftp = sess.sftp().unwrap();
                            let entries =
                                super::super::sftp_manager::do_list_files(&sftp, "/private/tmp")
                                    .unwrap();
                            assert!(!entries.is_empty());
                        }
                    }
                })
            })
            .collect();
        for worker in workers {
            worker.join().unwrap();
        }
    }

    #[test]
    #[ignore = "requires the isolated loopback SSH fixture documented in tests/README.md"]
    fn loopback_ssh_sftp_regression() {
        let port: u16 = std::env::var("WETERM_TEST_SSH_PORT")
            .expect("test port")
            .parse()
            .unwrap();
        let key = std::env::var("WETERM_TEST_SSH_KEY").expect("test key");
        let user = std::env::var("USER").unwrap();
        assert!(
            std::env::var("WETERM_DATA_DIR").is_ok(),
            "isolate known hosts"
        );
        trust_loopback_fixture(port);
        let root = std::env::temp_dir().join(format!(
            "weterm-integration-{}",
            super::super::file_ops::unique_suffix()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let sess = SftpSession::connect("127.0.0.1", port, &user, None, Some(&key), &SshRoute::Direct).unwrap();
        assert_eq!(sess.execute("printf 'connected'").unwrap(), "connected");
        assert!(sess
            .execute("printf 'expected error' >&2; exit 7")
            .unwrap_err()
            .contains("expected error"));
        let sftp = sess.sftp().unwrap();
        let destination = root.join("中文 'remote.txt");
        let path = destination.to_str().unwrap();
        std::fs::write(&destination, b"original").unwrap();
        let bytes = vec![42u8; 2 * 1024 * 1024];
        let cancelled = AtomicBool::new(false);
        let result = upload_one(&sftp, &mut &bytes[..], path, &cancelled, |_| {
            cancelled.store(true, Ordering::Relaxed)
        });
        assert!(result.unwrap_err().contains("Cancelled"));
        assert_eq!(std::fs::read(&destination).unwrap(), b"original");
        assert_eq!(
            std::fs::read_dir(&root).unwrap().count(),
            1,
            "staging file removed"
        );
        let no_cancel = AtomicBool::new(false);
        assert_eq!(
            upload_one(&sftp, &mut &bytes[..], path, &no_cancel, |_| {}).unwrap(),
            bytes.len() as u64
        );
        assert_eq!(std::fs::read(&destination).unwrap(), bytes);
        let local = root.join("download.txt");
        cancelled.store(false, Ordering::Relaxed);
        assert!(
            download_one(&sftp, path, &local, &cancelled, false, |_| {
                cancelled.store(true, Ordering::Relaxed)
            })
            .is_err()
        );
        assert!(!local.exists(), "cancelled downloads do not publish partial files");
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 1, "staging file removed");
        download_one(&sftp, path, &local, &no_cancel, false, |_| {}).unwrap();
        assert_eq!(std::fs::read(&local).unwrap(), bytes);
        let existing = root.join("existing.txt");
        std::fs::write(&existing, b"keep me").unwrap();
        assert!(download_one(&sftp, path, &existing, &no_cancel, false, |_| {})
            .unwrap_err()
            .contains("already exists"));
        assert_eq!(std::fs::read(&existing).unwrap(), b"keep me");
        download_one(&sftp, path, &existing, &no_cancel, true, |_| {}).unwrap();
        assert_eq!(std::fs::read(&existing).unwrap(), bytes);
        assert!(upload_one_with_mode(
            &sftp, &mut &b"do not replace"[..], path, &no_cancel, None, false, |_| {},
        ).is_err());
        assert_eq!(std::fs::read(&destination).unwrap(), bytes);
        let raced = root.join("late-collision");
        assert!(upload_one_with_mode(
            &sftp, &mut &bytes[..], raced.to_str().unwrap(), &no_cancel, None, false,
            |_| std::fs::write(&raced, b"another writer").unwrap(),
        ).is_err());
        assert_eq!(std::fs::read(&raced).unwrap(), b"another writer");
        let empty = root.join("tree/empty/nested");
        super::super::sftp_manager::do_create_dir(&sftp, empty.to_str().unwrap()).unwrap();
        super::super::sftp_manager::do_create_dir(&sftp, empty.to_str().unwrap()).unwrap();
        let entries = super::super::sftp_manager::do_list_files_recursive(
            &sftp,
            root.join("tree").to_str().unwrap(),
            &no_cancel,
        )
        .unwrap();
        assert_eq!(entries.len(), 2);
        assert!(
            super::super::sftp_manager::do_rename(&sftp, path, local.to_str().unwrap()).is_err()
        );
        assert!(destination.exists());
        let link = root.join("link");
        std::os::unix::fs::symlink(&destination, &link).unwrap();
        assert!(upload_one(
            &sftp,
            &mut &b"changed"[..],
            link.to_str().unwrap(),
            &no_cancel,
            |_| {}
        )
        .is_err());
        super::super::sftp_manager::do_delete(&sftp, link.to_str().unwrap()).unwrap();
        assert!(destination.exists());
        let mut connection =
            SshManager::create_connection("127.0.0.1", port, &user, None, Some(&key), &SshRoute::Direct).unwrap();
        connection.resize_pty(100, 30).unwrap();
        connection
            .shell_write("printf '\\344\\270\\255\\346\\226\\207\\360\\237\\232\\200\\n'\r")
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut output = String::new();
        while Instant::now() < deadline && !output.contains("中文🚀") {
            output.push_str(&connection.shell_read().unwrap());
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(output.contains("中文🚀"), "UTF-8 terminal output: {output}");
        connection.shell_write("exit\r").unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut closed = false;
        while Instant::now() < deadline {
            if connection.shell_read().is_err() {
                closed = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(closed, "closed shell must report a disconnect");
        std::fs::remove_dir_all(root).unwrap();
    }
}
