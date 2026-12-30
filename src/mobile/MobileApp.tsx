import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ask } from "@tauri-apps/plugin-dialog";
import { ArrowLeftRight, ChevronLeft, FolderOpen, Power, SquareTerminal, X } from "lucide-react";
import type { AppSettings, SavedConnection, SessionConfig } from "../types";
import { canReuseSecret, checkConnectionEdit, createConnectionStore } from "../savedConnections";
import { createId, COLOR_KEYS, normalizeHost, parseTheme } from "../logic";
import { defaultMonoFontStack } from "../platform";
import { progressStore, type ProgressData } from "../progressStore";
import { showToast } from "../toastStore";
import { expectTerminalClose } from "../terminalClose";
import ToastHost from "../components/ToastHost";
import MobileHome from "./MobileHome";
import SessionLinkPath from "./SessionLinkPath";
import { formatAddress } from "./desktopLink";
import type { OpenFormRequest } from "./MobileHome";
import MobileFiles from "./MobileFiles";
import MobileTerminal from "./MobileTerminal";
import MobileTransfers from "./MobileTransfers";
import { HostKeyDialog, type HostKeyProbe } from "./MobileDialogs";
import type { ConnectFormValues, MobileSessionInfo, MobileTransfer } from "./types";
import "../App.css";
import "./mobile.css";

interface TransferCompleteEvent {
  id: string;
  success: boolean;
  error: string;
}

interface TransferProgressPayload {
  id: string;
  written?: number;
  total?: number;
  speed?: number;
  eta?: number;
}

const DEFAULT_SETTINGS: AppSettings = {
  showCommandsTab: true, showTasksTab: true,
  maxSavedEntries: 10000, maxDisplayEntries: 50,
  showCpu: true, showMem: true, showLoginTime: true, showDuration: true,
  statusStyle: "text",
  theme: "system",
  fontFamily: "system-ui",
  uiFontFamily: "system-ui",
  terminalFontFamily: defaultMonoFontStack(),
  notepadFontFamily: defaultMonoFontStack(),
  terminalFontSize: 13, uiFontSize: 13, notepadFontSize: 11,
  showFileMeta: true,
  showFilePermissions: true, showFileOwner: true, showFileModified: true, showFileSize: true,
  fileColumnWidths: { perms: 68, owner: 48, modified: 60, size: 36 },
  showNotepadTab: true, notepadSavePath: "~/.weterm/notepad",
  activitySavePath: "~/.weterm/activity",
  showMonitorTab: false, monitorRefreshMs: 5000,
  monitorCpuAlert: 0, monitorMemAlert: 0, monitorAlertStreak: 3,
  terminalBgColor: "#000000", terminalFgColor: "#f5f5f7",
};

type MobileTab = "terminal" | "files" | "transfers";

export default function MobileApp() {
  const [ready, setReady] = useState(false);
  const [history, setHistory] = useState<SavedConnection[]>([]);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [sessions, setSessions] = useState<MobileSessionInfo[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [tab, setTab] = useState<MobileTab>("terminal");
  const [transfers, setTransfers] = useState<MobileTransfer[]>([]);
  const [downloadRevision, setDownloadRevision] = useState(0);
  const [hostKeyPrompt, setHostKeyPrompt] = useState<HostKeyProbe | null>(null);
  const [openFormRequest, setOpenFormRequest] = useState<OpenFormRequest | null>(null);
  const [showTransfersSheet, setShowTransfersSheet] = useState(false);
  const [showLocalFilesSheet, setShowLocalFilesSheet] = useState(false);
  const [filesInitialMode, setFilesInitialMode] = useState<"remote" | "local">("remote");

  const connectionStore = useMemo(() => createConnectionStore(invoke, setHistory, showToast), []);
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const transfersRef = useRef(transfers);
  transfersRef.current = transfers;
  const hostKeyDecisionRef = useRef<((accepted: boolean) => void) | null>(null);
  const formNonceRef = useRef(0);
  const tpBufferRef = useRef<Record<string, TransferProgressPayload>>({});
  const tpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const transferDoneRef = useRef(new Map<string, () => void>());

  // ── Boot: load saved connections and settings ──
  useEffect(() => {
    let disposed = false;
    Promise.allSettled([
      connectionStore.load(),
      invoke<AppSettings>("load_settings"),
    ]).then(([connections, loadedSettings]) => {
      if (disposed) return;
      if (connections.status === "rejected") {
        showToast(`Cannot load saved connections: ${connections.reason}`);
      }
      if (loadedSettings.status === "fulfilled") {
        setSettings({ ...DEFAULT_SETTINGS, ...loadedSettings.value });
      }
      setReady(true);
    });
    return () => { disposed = true; };
  }, [connectionStore]);

  // Track the visual viewport so the on-screen keyboard shrinks the app
  // instead of covering the terminal key bar or the active input.
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const update = () => {
      document.documentElement.style.setProperty("--m-vh", `${Math.round(viewport.height)}px`);
    };
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
      document.documentElement.style.removeProperty("--m-vh");
    };
  }, []);

  // Apply theme, fonts and custom colors (same semantics as the desktop app).
  useEffect(() => {
    document.documentElement.style.setProperty("--ui-font-size", settings.uiFontSize + "px");
    document.documentElement.style.setProperty("--app-font", settings.uiFontFamily);

    let resolved = settings.theme;
    if (resolved === "system") {
      resolved = window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    }
    document.documentElement.setAttribute("data-theme", resolved);

    for (const key of COLOR_KEYS) document.documentElement.style.removeProperty(key);
    if (settings.theme === "custom" && settings.customColors) {
      try {
        const colors = parseTheme(settings.customColors);
        for (const [key, value] of Object.entries(colors)) {
          document.documentElement.style.setProperty(key, value);
        }
      } catch { /* ignore malformed custom palette */ }
    }

    if (settings.theme === "system") {
      const media = window.matchMedia("(prefers-color-scheme: dark)");
      const handler = (event: MediaQueryListEvent) => {
        document.documentElement.setAttribute("data-theme", event.matches ? "dark" : "light");
      };
      media.addEventListener("change", handler);
      return () => media.removeEventListener("change", handler);
    }
  }, [settings.theme, settings.uiFontSize, settings.uiFontFamily, settings.terminalFontFamily, settings.customColors]);

  // ── Host-key confirmation ──
  const answerHostKeyPrompt = useCallback((accepted: boolean) => {
    setHostKeyPrompt(null);
    const resolve = hostKeyDecisionRef.current;
    hostKeyDecisionRef.current = null;
    resolve?.(accepted);
  }, []);

  // ── Transfer events ──
  useEffect(() => {
    const flush = () => {
      const updates = tpBufferRef.current;
      tpBufferRef.current = {};
      tpTimerRef.current = null;

      const progressUpdates: Record<string, ProgressData> = {};
      for (const [id, payload] of Object.entries(updates)) {
        progressUpdates[id] = {
          written: payload.written ?? 0,
          total: payload.total ?? 0,
          speed: payload.speed ?? 0,
          eta: payload.eta ?? 0,
        };
      }
      if (Object.keys(progressUpdates).length) progressStore.updateMany(progressUpdates);

      setTransfers(prev => {
        let changed = false;
        const next = prev.map(item => {
          if (item.status === "waiting" && updates[item.id]) {
            changed = true;
            return { ...item, status: "transferring" as const };
          }
          return item;
        });
        return changed ? next : prev;
      });
    };

    const unlistenProgress = listen<TransferProgressPayload>("transfer-progress", event => {
      tpBufferRef.current[event.payload.id] = event.payload;
      if (!tpTimerRef.current) tpTimerRef.current = setTimeout(flush, 400);
    });

    const unlistenComplete = listen<TransferCompleteEvent>("transfer-complete", event => {
      const { id, success, error } = event.payload;
      // Fold any not-yet-flushed progress into the store so the final byte
      // count is recorded even when completion races the 400 ms batch timer.
      const pending = tpBufferRef.current[id];
      delete tpBufferRef.current[id];
      if (pending) {
        progressStore.update(id, {
          written: pending.written ?? 0,
          total: pending.total ?? 0,
          speed: pending.speed ?? 0,
          eta: pending.eta ?? 0,
        });
      }
      const final = progressStore.getSnapshot()[id];
      const cancelled = !success && /cancelled/i.test(error);
      if (success) setDownloadRevision(n => n + 1);
      if (!success && !cancelled) showToast(`Transfer failed: ${error}`);
      if (final) progressStore.update(id, { ...final, speed: 0, eta: 0 });
      setTransfers(prev => prev.map(item => item.id === id ? {
        ...item,
        status: success ? "done" : cancelled ? "cancelled" : "error",
        error: success ? undefined : error,
        written: final?.written ?? item.written,
        total: final?.total ?? item.total,
        speed: 0,
        eta: 0,
      } : item));
      const done = transferDoneRef.current.get(id);
      if (done) {
        transferDoneRef.current.delete(id);
        done();
      }
    });

    return () => {
      unlistenProgress.then(fn => fn()).catch(() => {});
      unlistenComplete.then(fn => fn()).catch(() => {});
      if (tpTimerRef.current) {
        clearTimeout(tpTimerRef.current);
        tpTimerRef.current = null;
      }
    };
  }, []);

  const startTransfer = useCallback(async (
    item: Omit<MobileTransfer, "status" | "written" | "total" | "speed" | "eta">,
    task: () => Promise<unknown>,
  ) => {
    const entry: MobileTransfer = {
      ...item,
      status: "waiting",
      written: 0, total: 0, speed: 0, eta: 0,
    };
    setTransfers(prev => [...prev, entry]);
    let resolveDone: (() => void) | undefined;
    const completed = new Promise<void>(resolve => {
      resolveDone = resolve;
      transferDoneRef.current.set(entry.id, resolve);
    });
    try {
      await task();
    } catch (error) {
      transferDoneRef.current.delete(entry.id);
      resolveDone?.();
      setTransfers(prev => prev.map(t => t.id === entry.id
        ? { ...t, status: "error", error: String(error) }
        : t));
      showToast(`Transfer failed: ${error}`);
      return;
    }
    // All startTransfer callers launch background SFTP commands. Wait for
    // their completion event so callers can refresh the file list in place.
    await completed;
  }, []);

  const cancelTransfer = useCallback(async (id: string) => {
    try {
      await invoke("cancel_transfer", { transferId: id });
    } catch (error) {
      showToast(`Could not cancel transfer: ${error}`);
    }
  }, []);

  const clearFinishedTransfers = useCallback(() => {
    const finished = new Set(transfersRef.current
      .filter(item => item.status !== "waiting" && item.status !== "transferring")
      .map(item => item.id));
    for (const id of finished) progressStore.remove(id);
    setTransfers(prev => prev.filter(item => !finished.has(item.id)));
  }, []);

  // ── Connecting ──
  const connectValues = useCallback(async (
    values: ConnectFormValues,
    saved?: SavedConnection,
    presetPassword?: string,
  ) => {
    const host = normalizeHost(values.host);
    const port = values.port;
    const username = values.username.trim();
    const authType = values.authType;
    const keyPath = values.keyPath.trim();
    const desktopId = values.desktopId;
    if (desktopId !== undefined && (!desktopId || saved || presetPassword !== undefined)) {
      throw new Error("电脑连接需要单独登录。");
    }

    const identity = { username, host, port, authType, keyPath };
    if (saved) checkConnectionEdit(history, saved, identity);
    let password = presetPassword ?? values.password;
    let usedSavedSecret = !!presetPassword;
    if (saved && !password && canReuseSecret(saved, identity)) {
      try {
        password = await invoke<string>("keychain_get", { username, host, port });
        usedSavedSecret = true;
      } catch (error) {
        throw new Error(`Cannot read the saved credential. Enter it again to connect. ${error}`);
      }
    }
    if (authType === "password" && !password) throw new Error("Enter a password for this connection");

    // Confirm unknown host keys before any password or key material is sent.
    const probe = await invoke<HostKeyProbe>("ssh_probe_host_key", { host, port, desktopId });
    if (!probe.known) {
      if (!probe.challengeId) throw new Error("Host-key confirmation is missing its challenge token");
      if (hostKeyDecisionRef.current) {
        await invoke("ssh_confirm_host_key", { challengeId: probe.challengeId, accept: false });
        throw new Error("Another host-key confirmation is already open");
      }
      const accepted = await new Promise<boolean>(resolve => {
        hostKeyDecisionRef.current = resolve;
        setHostKeyPrompt(probe);
      });
      await invoke("ssh_confirm_host_key", { challengeId: probe.challengeId, accept: accepted });
      if (!accepted) throw new Error("Connection cancelled; the host key was not saved");
    }

    const id = createId();
    const name = values.name.trim() || `${username}@${host}`;
    const homePath = await invoke<string>("ssh_connect", {
      id, host, port, username, desktopId,
      password: authType !== "agent" ? password : null,
      keyPath: authType === "key" ? keyPath : null,
    });

    const config: SessionConfig = {
      id, name, host, port, username, authType,
      keyPath: authType === "key" ? keyPath : undefined,
    };
    if (!desktopId) {
      try {
        await connectionStore.remember({ ...config, password }, saved, usedSavedSecret);
      } catch (error) {
        showToast(`Connected, but could not save the connection: ${error}`);
      }
    }
    setOpenFormRequest(null);
    setSessions(prev => [...prev, { id, name, homePath, connectedAt: Date.now(), config, desktopId }]);
    setActiveId(id);
    setTab("terminal");
  }, [connectionStore, history]);

  const connectSaved = useCallback(async (saved: SavedConnection) => {
    if (saved.authType === "agent") {
      formNonceRef.current += 1;
      setOpenFormRequest({
        nonce: formNonceRef.current,
        saved,
        message: "SSH agent forwarding is not available on iPhone. Choose a password or private key instead.",
      });
      return;
    }
    let password = "";
    if (saved.hasKeychainSecret) {
      try {
        password = await invoke<string>("keychain_get", {
          username: saved.username, host: saved.host, port: saved.port,
        });
      } catch {
        formNonceRef.current += 1;
        setOpenFormRequest({
          nonce: formNonceRef.current,
          saved,
          message: saved.authType === "key"
            ? "Enter the key passphrase again (the Keychain entry is unavailable)."
            : "Enter the password again (the Keychain entry is unavailable).",
        });
        return;
      }
    } else if (saved.authType === "password") {
      formNonceRef.current += 1;
      setOpenFormRequest({
        nonce: formNonceRef.current,
        saved,
        message: "Enter the password to connect.",
      });
      return;
    }
    await connectValues({
      name: saved.name,
      host: saved.host,
      port: saved.port,
      username: saved.username,
      authType: saved.authType === "key" ? "key" : "password",
      password,
      keyPath: saved.keyPath ?? "",
    }, saved, password);
  }, [connectValues]);

  const deleteSaved = useCallback(async (saved: SavedConnection) => {
    const confirmed = await ask(`Remove “${saved.name}” from saved connections?`, {
      title: "Remove connection",
      kind: "warning",
      okLabel: "Remove",
      cancelLabel: "Cancel",
    }).catch(() => false);
    if (!confirmed) return;
    try {
      await connectionStore.remove(saved);
    } catch (error) {
      showToast(`Cannot remove connection: ${error}`);
    }
  }, [connectionStore]);

  const disconnect = useCallback(async (id: string) => {
    const session = sessionsRef.current.find(item => item.id === id);
    if (session) {
      const confirmed = await ask(`Disconnect from ${session.name}?`, {
        title: "Disconnect",
        kind: "warning",
        okLabel: "Disconnect",
        cancelLabel: "Cancel",
      }).catch(() => false);
      if (!confirmed) return;
      expectTerminalClose([session.config]);
    }
    const activeTransfers = transfersRef.current.filter(item =>
      item.sessionId === id && (item.status === "waiting" || item.status === "transferring"));
    await Promise.allSettled(activeTransfers.map(item =>
      invoke("cancel_transfer", { transferId: item.id })));
    try { await invoke("ssh_disconnect", { id }); } catch { /* already closed */ }
    setSessions(prev => prev.filter(item => item.id !== id));
    setActiveId(current => current === id ? null : current);
  }, []);

  const resume = useCallback((id: string) => {
    setOpenFormRequest(null);
    setActiveId(id);
    setTab("terminal");
  }, []);

  const activeSession = useMemo(
    () => sessions.find(session => session.id === activeId) ?? null,
    [sessions, activeId],
  );

  const activeTransferCount = transfers.filter(t => t.status === "waiting" || t.status === "transferring").length;

  return (
    <div className="m-app">
      {!ready ? (
        <div className="m-splash">
          <div className="m-splash-mark">W</div>
          <div className="m-splash-title">Weterm</div>
          <span className="m-spinner" />
        </div>
      ) : null}
      {sessions.length > 0 && (
        <div className="m-workspace" style={activeSession ? undefined : { display: "none" }}>
          {activeSession && (
          <header className="m-topbar">
            <button className="m-topbar-back" onClick={() => setActiveId(null)} aria-label="Back to sessions">
              <ChevronLeft size={22} /> Sessions
            </button>
            <div className="m-topbar-title">
              <div className="m-topbar-name">{activeSession.name}</div>
              <div className="m-topbar-sub">
                {activeSession.desktopId && !activeSession.disconnected
                  ? <SessionLinkPath key={activeSession.id} desktopId={activeSession.desktopId} />
                  : <>{activeSession.disconnected && "断开 · "}{activeSession.config.username}@{formatAddress(activeSession.config)}</>}
              </div>
            </div>
            <button
              className="m-topbar-action"
              onClick={() => void disconnect(activeSession.id)}
              aria-label="Disconnect"
            >
              <Power size={18} />
            </button>
          </header>
          )}

          <main className="m-content">
            {/* A PTY read consumes its bytes. Keep one xterm per live session
                so returning home or switching servers never loses that output. */}
            {sessions.map(session => {
              const visible = tab === "terminal" && session.id === activeId;
              return (
                <div key={session.id} className={`m-pane${visible ? " active" : ""}`} aria-hidden={!visible}>
                  <MobileTerminal
                    session={session.config}
                    viaMac={!!session.desktopId}
                    onConnectionChange={connected => setSessions(prev => prev.map(item =>
                      item.id === session.id ? { ...item, disconnected: !connected } : item))}
                    fontSize={settings.terminalFontSize}
                    fontFamily={settings.terminalFontFamily}
                    terminalBgColor={settings.terminalBgColor}
                    terminalFgColor={settings.terminalFgColor}
                  />
                </div>
              );
            })}
            {activeSession && tab === "files" && (
              <MobileFiles
                key={`${activeSession.id}:${filesInitialMode}`}
                sessionId={activeSession.id}
                homePath={activeSession.remotePath ?? activeSession.homePath}
                onRemoteNavigate={path => setSessions(prev => prev.map(session =>
                  session.id === activeSession.id ? { ...session, remotePath: path } : session))}
                downloadRevision={downloadRevision}
                startTransfer={startTransfer}
                initialMode={filesInitialMode}
              />
            )}
            {activeSession && tab === "transfers" && (
              <MobileTransfers
                transfers={transfers}
                onCancel={id => void cancelTransfer(id)}
                onClearFinished={clearFinishedTransfers}
                onOpenDownloadsFolder={() => {
                  setFilesInitialMode("local");
                  setTab("files");
                }}
              />
            )}
          </main>

          <nav className="m-tabbar" aria-label="Primary">
            <button
              className={tab === "terminal" ? "active" : ""}
              onClick={() => setTab("terminal")}
              aria-label="Terminal"
            >
              <SquareTerminal size={21} />
              <span>Terminal</span>
            </button>
            <button
              className={tab === "files" ? "active" : ""}
              onClick={() => {
                setFilesInitialMode("remote");
                setTab("files");
              }}
              aria-label="Files"
            >
              <FolderOpen size={21} />
              <span>Files</span>
            </button>
            <button
              className={tab === "transfers" ? "active" : ""}
              onClick={() => setTab("transfers")}
              aria-label="Transfers"
            >
              <ArrowLeftRight size={21} />
              <span>Transfers</span>
              {activeTransferCount > 0 && <i className="m-tab-badge">{activeTransferCount}</i>}
            </button>
          </nav>
        </div>
      )}
      {ready && !activeSession && (
        <MobileHome
          history={history}
          sessions={sessions}
          activeId={activeId}
          connect={connectValues}
          connectSaved={connectSaved}
          disconnect={disconnect}
          deleteSaved={deleteSaved}
          onResume={resume}
          openFormRequest={openFormRequest}
          transferCount={activeTransferCount}
          onOpenTransfers={() => setShowTransfersSheet(true)}
        />
      )}

      {showTransfersSheet && (
        <div className="m-screen-overlay">
          <header className="m-topbar">
            <button
              className="m-topbar-back"
              onClick={() => {
                setShowLocalFilesSheet(false);
                setShowTransfersSheet(false);
              }}
              aria-label="Close transfers"
            >
              <X size={20} /> Close
            </button>
            <div className="m-topbar-title">
              <div className="m-topbar-name">Transfers</div>
            </div>
            <span className="m-topbar-spacer" />
          </header>
          <div className="m-content m-content-plain">
            <MobileTransfers
              transfers={transfers}
              onCancel={id => void cancelTransfer(id)}
              onClearFinished={clearFinishedTransfers}
              onOpenDownloadsFolder={() => setShowLocalFilesSheet(true)}
            />
          </div>
        </div>
      )}

      {showLocalFilesSheet && (
        <div className="m-screen-overlay m-screen-overlay-pushed">
          <header className="m-topbar">
            <button
              className="m-topbar-back"
              onClick={() => setShowLocalFilesSheet(false)}
              aria-label="Back to Transfers"
            >
              <ChevronLeft size={22} /> Transfers
            </button>
            <div className="m-topbar-title">
              <div className="m-topbar-name">Downloads</div>
              <div className="m-topbar-sub">On My iPhone</div>
            </div>
            <span className="m-topbar-spacer" />
          </header>
          <div className="m-content">
            <MobileFiles localOnly initialMode="local" downloadRevision={downloadRevision} />
          </div>
        </div>
      )}

      {hostKeyPrompt && (
        <HostKeyDialog probe={hostKeyPrompt} onAnswer={answerHostKeyPrompt} />
      )}

      <ToastHost dismissAfter={5000} />
    </div>
  );
}
