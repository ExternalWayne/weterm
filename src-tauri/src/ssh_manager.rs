use ssh2::{Channel, CheckResult, KnownHostFileKind, KnownHostKeyFormat, Session, Sftp};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

static KNOWN_HOSTS_LOCK: Mutex<()> = Mutex::new(());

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

/// Trust-on-first-use host key check. New hosts are recorded in ~/.weterm/known_hosts;
/// changed keys are rejected to reduce MITM risk.
fn verify_host_key(session: &Session, host: &str, port: u16) -> Result<(), String> {
    let _guard = KNOWN_HOSTS_LOCK.lock().map_err(|e| e.to_string())?;
    let mut kh = session
        .known_hosts()
        .map_err(|e| format!("known_hosts: {}", e))?;
    let path = known_hosts_path()?;
    if path.exists() {
        kh.read_file(&path, KnownHostFileKind::OpenSSH)
            .map_err(|e| format!("Read known hosts: {e}"))?;
    }
    let (key, key_type) = session
        .host_key()
        .ok_or("No host key received".to_string())?;
    let key_fmt: KnownHostKeyFormat = key_type.into();
    match kh.check_port(host, port, key) {
        CheckResult::Match => Ok(()),
        CheckResult::Mismatch => Err(format!(
            "Host key for {}:{} has changed; possible security issue",
            host, port
        )),
        CheckResult::Failure => Err("Host key verification failed".to_string()),
        CheckResult::NotFound => {
            let entry = format!("[{}]:{}", host, port);
            kh.add(&entry, key, "weterm", key_fmt)
                .map_err(|e| format!("add known host: {}", e))?;
            kh.write_file(&path, KnownHostFileKind::OpenSSH)
                .map_err(|e| format!("save known_hosts: {}", e))?;
            Ok(())
        }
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
) -> Result<Session, String> {
    let tcp = connect_tcp(host, port)?;
    let mut session = Session::new().map_err(|e| e.to_string())?;
    session.set_tcp_stream(tcp);
    session.set_timeout(SSH_TIMEOUT_MS);
    session
        .handshake()
        .map_err(|e| format!("Handshake: {e}"))?;
    verify_host_key(&session, host, port)?;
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
    pub fn connect(
        host: &str,
        port: u16,
        username: &str,
        password: Option<&str>,
        key_path: Option<&str>,
    ) -> Result<Self, String> {
        let session = open_authenticated_session(host, port, username, password, key_path)
            .map_err(|e| format!("SFTP {e}"))?;
        let sftp = session.sftp().map_err(|e| {
            format!("Cannot start SFTP subsystem: {e}. Check that SFTP is enabled on the server.")
        })?;
        Ok(SftpSession {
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
    ) -> Result<u64, String> {
        let sftp = sess.transfer_sftp(cancel)?;
        if std::fs::symlink_metadata(local)
            .map_err(|e| format!("Inspect local {local}: {e}"))?
            .file_type()
            .is_symlink()
        {
            upload_link(&sftp, Path::new(local), Path::new(remote), cancel)?;
            Progress::new(app, transfer_id, 0).update(0, true);
            return Ok(0);
        }
        let total = std::fs::metadata(local).map_err(|e| e.to_string())?.len();
        let mut progress = Progress::new(app, transfer_id, total);
        let mut reader = std::fs::File::open(local).map_err(|e| e.to_string())?;
        let written = upload_one_with_mode(
            &sftp,
            &mut reader,
            remote,
            cancel,
            Some(
                std::fs::metadata(local)
                    .map_err(|e| e.to_string())?
                    .permissions()
                    .mode(),
            ),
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

    pub fn upload_dir(
        sess: &SftpSession,
        local_dir: &str,
        remote_dir: &str,
        transfer_id: &str,
        app: &AppHandle,
        cancel: &Arc<AtomicBool>,
    ) -> Result<u64, String> {
        let mut progress = Progress::new(app, transfer_id, 0);
        let written = upload_tree(sess, local_dir, remote_dir, cancel, |done, total| {
            progress.total = total;
            progress.update(done, false);
        })?;
        progress.update(written, true);
        Ok(written)
    }
}

fn download_one(
    sftp: &Sftp,
    remote: &str,
    local: &Path,
    cancel: &AtomicBool,
    progress: impl FnMut(u64),
) -> Result<u64, String> {
    let mut reader = sftp.open(Path::new(remote)).map_err(|e| e.to_string())?;
    let mut replacement = super::file_ops::LocalReplacement::new(local)?;
    let written =
        super::file_ops::copy_cancelled(&mut reader, &mut replacement.file, cancel, progress)?;
    if cancel.load(Ordering::Relaxed) {
        return Err("Cancelled".into());
    }
    if let Some(mode) = reader
        .stat()
        .map_err(|e| format!("Read remote file attributes: {e}"))?
        .perm
    {
        replacement
            .file
            .set_permissions(std::fs::Permissions::from_mode(mode & 0o777))
            .map_err(|e| format!("Set local file permissions: {e}"))?;
    }
    replacement.commit()?;
    Ok(written)
}

pub fn upload_one(
    sftp: &Sftp,
    reader: &mut impl Read,
    remote: &str,
    cancel: &AtomicBool,
    progress: impl FnMut(u64),
) -> Result<u64, String> {
    upload_one_with_mode(sftp, reader, remote, cancel, None, progress)
}

fn upload_one_with_mode(
    sftp: &Sftp,
    reader: &mut impl Read,
    remote: &str,
    cancel: &AtomicBool,
    source_mode: Option<u32>,
    progress: impl FnMut(u64),
) -> Result<u64, String> {
    use ssh2::{OpenFlags, OpenType};
    let destination = Path::new(remote);
    let temp = destination
        .parent()
        .ok_or("No parent")?
        .join(format!(".weterm-{}.part", super::file_ops::unique_suffix()));
    let existing = sftp.lstat(destination).ok();
    if existing
        .as_ref()
        .is_some_and(|s| s.perm.unwrap_or(0) & 0o170000 == 0o120000)
    {
        return Err("Refusing to replace a symbolic link. Open its target instead.".into());
    }
    let temp_mode = source_mode
        .map(|m| ((m & 0o777) | 0o600) as i32)
        .unwrap_or(0o644);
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
        let final_mode = source_mode
            .map(|mode| mode & 0o777)
            .or_else(|| existing.as_ref().and_then(|stat| stat.perm.map(|p| p & 0o777)));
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
        commit_remote_item(sftp, &temp, destination)?;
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
    std::os::unix::fs::symlink(&target, &temp)
        .map_err(|e| format!("Create local link {}: {e}", destination.display()))?;
    let result = if cancel.load(Ordering::Relaxed) {
        Err("Cancelled".into())
    } else if let Ok(existing) = std::fs::symlink_metadata(destination) {
        if existing.is_dir() {
            Err(format!(
                "Destination is a directory: {}",
                destination.display()
            ))
        } else {
            let backup = parent.join(format!(
                ".weterm-{}.backup",
                super::file_ops::unique_suffix()
            ));
            match std::fs::rename(destination, &backup) {
                Err(error) => Err(format!(
                    "Preserve local link {}: {error}",
                    destination.display()
                )),
                Ok(()) => match std::fs::rename(&temp, destination) {
                    Ok(()) => {
                        if let Err(error) = std::fs::remove_file(&backup) {
                            eprintln!(
                                "Link replaced, but original backup could not be removed at {}: {error}",
                                backup.display()
                            );
                        }
                        Ok(())
                    }
                    Err(error) => match std::fs::rename(&backup, destination) {
                        Ok(()) => Err(format!(
                            "Replace local link failed; original restored: {error}"
                        )),
                        Err(restore) => Err(format!(
                            "Replace local link failed: {error}. Original retained at {} (restore: {restore})",
                            backup.display()
                        )),
                    },
                },
            }
        }
    } else {
        std::fs::rename(&temp, destination)
            .map_err(|e| format!("Replace local link {}: {e}", destination.display()))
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
    ) -> Result<ManagedConnection, String> {
        let tcp = connect_tcp(host, port)?;
        let mut session = Session::new().map_err(|e| e.to_string())?;
        session.set_tcp_stream(tcp);
        session.set_timeout(SSH_TIMEOUT_MS);
        session
            .handshake()
            .map_err(|e| format!("Handshake: {}", e))?;
        verify_host_key(&session, host, port)?;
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
            return Err("Auth failed".into());
        }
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
                |n| progress(written + n, total),
            )?;
        }
    }
    progress(written, total);
    Ok(written)
}

fn upload_tree(
    sess: &SftpSession,
    local_dir: &str,
    remote_dir: &str,
    cancel: &AtomicBool,
    mut progress: impl FnMut(u64, u64),
) -> Result<u64, String> {
    let local_dir = trim_trailing_slashes(local_dir);
    let remote_dir = trim_trailing_slashes(remote_dir);
    let sftp = sess.transfer_sftp(cancel)?;
    if std::fs::symlink_metadata(local_dir)
        .map_err(|e| format!("Inspect local directory {local_dir}: {e}"))?
        .file_type()
        .is_symlink()
    {
        upload_link(&sftp, Path::new(local_dir), Path::new(remote_dir), cancel)?;
        progress(0, 0);
        return Ok(0);
    }
    let files = list_local_recursive(Path::new(local_dir), cancel)?;
    let total = files
        .iter()
        .filter(|(_, dir, _)| !dir)
        .map(|(_, _, size)| size)
        .sum();
    super::sftp_manager::do_create_dir(&sftp, remote_dir)?;
    let mut written = 0;
    for (path, is_dir, _) in files {
        if cancel.load(Ordering::Relaxed) {
            return Err("Cancelled".into());
        }
        let rel = super::file_ops::relative_path(Path::new(local_dir), &path)?;
        let destination = Path::new(remote_dir).join(rel);
        let destination = destination.to_str().ok_or("Invalid path")?;
        if is_dir {
            super::sftp_manager::do_create_dir(&sftp, destination)?;
        } else if std::fs::symlink_metadata(&path)
            .map_err(|e| format!("Inspect {}: {e}", path.display()))?
            .file_type()
            .is_symlink()
        {
            upload_link(&sftp, &path, Path::new(destination), cancel)?;
        } else {
            let mut reader = std::fs::File::open(&path)
                .map_err(|e| format!("Open local file {}: {e}", path.display()))?;
            written += upload_one_with_mode(
                &sftp,
                &mut reader,
                destination,
                cancel,
                Some(
                    std::fs::metadata(&path)
                        .map_err(|e| e.to_string())?
                        .permissions()
                        .mode(),
                ),
                |n| progress(written + n, total),
            )
            .map_err(|e| format!("Upload {} -> {destination}: {e}", path.display()))?;
        }
    }
    progress(written, total);
    Ok(written)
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

#[cfg(test)]
mod integration_tests {
    use super::*;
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
        let user = std::env::var("USER").unwrap();
        let first = SftpSession::connect("127.0.0.1", port, &user, None, Some(&key)).unwrap();
        let second = SftpSession::connect("127.0.0.1", port, &user, None, Some(&key)).unwrap();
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
        // Replacing links must replace the link, never overwrite its target.
        let source_link = src.join("node_modules/.bin/jsesc");
        let remote_link = remote.join("node_modules/.bin/jsesc");
        let local_link = local.join("node_modules/.bin/jsesc");
        let token = AtomicBool::new(false);
        {
            let sf = first.sftp().unwrap();
            upload_link(&sf, &source_link, &remote_link, &token).unwrap();
            download_link(&sf, &remote_link, &local_link, &token).unwrap();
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
        std::os::unix::fs::symlink(&protected, local.join("blocked-dir")).unwrap();
        assert!(download_tree(
            &first,
            remote.to_str().unwrap(),
            local.to_str().unwrap(),
            &no,
            |_, _| {}
        )
        .is_err());
        assert!(!protected.join("never-write").exists());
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
        let sess = Arc::new(
            SftpSession::connect(
                "127.0.0.1",
                port,
                &std::env::var("USER").unwrap(),
                None,
                Some(&key),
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
        let root = std::env::temp_dir().join(format!(
            "weterm-integration-{}",
            super::super::file_ops::unique_suffix()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let sess = SftpSession::connect("127.0.0.1", port, &user, None, Some(&key)).unwrap();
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
        std::fs::write(&local, b"keep me").unwrap();
        cancelled.store(false, Ordering::Relaxed);
        assert!(
            download_one(&sftp, path, &local, &cancelled, |_| {
                cancelled.store(true, Ordering::Relaxed)
            })
            .is_err()
        );
        assert_eq!(std::fs::read(&local).unwrap(), b"keep me");
        download_one(&sftp, path, &local, &no_cancel, |_| {}).unwrap();
        assert_eq!(std::fs::read(&local).unwrap(), bytes);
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
            SshManager::create_connection("127.0.0.1", port, &user, None, Some(&key)).unwrap();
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
