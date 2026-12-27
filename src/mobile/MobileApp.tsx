import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ask } from "@tauri-apps/plugin-dialog";
import { ArrowLeftRight, ChevronLeft, FolderOpen, Power, SquareTerminal, X } from "lucide-react";
import type { AppSettings, SavedConnection, SessionConfig } from "../types";
import { connectionKey, COLOR_KEYS, normalizeHost, parseTheme } from "../logic";
import { defaultMonoFontStack } from "../platform";
import { progressStore, type ProgressData } from "../progressStore";
import { showToast } from "../toastStore";
import ToastHost from "../components/ToastHost";
import MobileHome from "./MobileHome";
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
  const [hostKeyPrompt, setHostKeyPrompt] = useState<HostKeyProbe | null>(null);
  const [openFormRequest, setOpenFormRequest] = useState<OpenFormRequest | null>(null);
  const [showTransfersSheet, setShowTransfersSheet] = useState(false);

  const historyRef = useRef(history);
  historyRef.current = history;
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const transfersRef = useRef(transfers);
  transfersRef.current = transfers;
  const hostKeyDecisionRef = useRef<((accepted: boolean) => void) | null>(null);
  const formNonceRef = useRef(0);
  const connectionsQueue = useRef<Promise<unknown>>(Promise.resolve());
  const tpBufferRef = useRef<Record<string, TransferProgressPayload>>({});
  const tpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ── Boot: load saved connections and settings ──
  useEffect(() => {
    let disposed = false;
    Promise.allSettled([
      invoke<SavedConnection[]>("load_connections"),
      invoke<AppSettings>("load_settings"),
    ]).then(([connections, loadedSettings]) => {
      if (disposed) return;
      if (connections.status === "fulfilled") {
        historyRef.current = connections.value;
        setHistory(connections.value);
      } else {
        showToast(`Cannot load saved connections: ${connections.reason}`);
      }
      if (loadedSettings.status === "fulfilled") {
        setSettings({ ...DEFAULT_SETTINGS, ...loadedSettings.value });
      }
      setReady(true);
    });
    return () => { disposed = true; };
  }, []);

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

  const updateSavedConnections = useCallback((update: (current: SavedConnection[]) => SavedConnection[]) => {
    const pending = connectionsQueue.current.catch(() => {}).then(async () => {
      const next = update(historyRef.current);
      await invoke("save_connections", { list: next });
      historyRef.current = next;
      setHistory(next);
    });
    connectionsQueue.current = pending;
    return pending;
  }, []);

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
    try {
      await task();
    } catch (error) {
      setTransfers(prev => prev.map(t => t.id === entry.id
        ? { ...t, status: "error", error: String(error) }
        : t));
      showToast(`Transfer failed: ${error}`);
    }
  }, []);

  const cancelTransfer = useCallback(async (id: string) => {
    try {
      await invoke("cancel_transfer", { transferId: id });
    } catch (error) {
      showToast(`Could not cancel transfer: ${error}`);
    }
  }, []);

  const clearFinishedTransfers = useCallback(() => {
    setTransfers(prev => {
      for (const item of prev) {
        if (item.status !== "waiting" && item.status !== "transferring") progressStore.remove(item.id);
      }
      return prev.filter(t => t.status === "waiting" || t.status === "transferring");
    });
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

    let password = presetPassword ?? values.password;
    if (authType !== "agent" && !password && saved?.hasKeychainSecret) {
      const sameEndpoint = saved.username === username && saved.host === host && saved.port === port;
      const sameAuth = saved.authType === authType;
      if (sameEndpoint && sameAuth) {
        try {
          password = await invoke<string>("keychain_get", {
            username: saved.username, host: saved.host, port: saved.port,
          });
        } catch (error) {
          if (authType === "password") {
            throw new Error(`The saved password could not be read from the Keychain: ${error}`);
          }
        }
      } else if (sameAuth && authType === "password") {
        try {
          password = await invoke<string>("keychain_get", {
            username: saved.username, host: saved.host, port: saved.port,
          });
        } catch (error) {
          throw new Error(`The saved password could not be read from the Keychain: ${error}`);
        }
      }
    }
    if (authType === "password" && !password) throw new Error("Enter a password for this connection");

    // Confirm unknown host keys before any password or key material is sent.
    const probe = await invoke<HostKeyProbe>("ssh_probe_host_key", { host, port });
    if (!probe.known) {
      if (!probe.challengeId) throw new Error("Host-key confirmation is missing its challenge token");
      if (hostKeyDecisionRef.current) throw new Error("Another host-key confirmation is already open");
      const accepted = await new Promise<boolean>(resolve => {
        hostKeyDecisionRef.current = resolve;
        setHostKeyPrompt(probe);
      });
      await invoke("ssh_confirm_host_key", { challengeId: probe.challengeId, accept: accepted });
      if (!accepted) throw new Error("Connection cancelled; the host key was not saved");
    }

    const id = crypto.randomUUID();
    const name = values.name.trim() || `${username}@${host}`;
    const homePath = await invoke<string>("ssh_connect", {
      id, host, port, username,
      password: authType !== "agent" ? password : null,
      keyPath: authType === "key" ? keyPath : null,
    });

    let keychainSaved = false;
    if (authType !== "agent" && password) {
      try {
        await invoke("keychain_save", { username, host, port, password });
        keychainSaved = true;
      } catch (error) {
        showToast(`Connected, but password could not be saved: ${error}`);
      }
    }

    if (saved?.hasKeychainSecret) {
      const keyChanged = saved.username !== username || saved.host !== host || saved.port !== port;
      const authChanged = saved.authType !== authType;
      if (keyChanged || authType === "agent" || (authChanged && !password)) {
        invoke("keychain_delete", {
          username: saved.username, host: saved.host, port: saved.port,
        }).catch(error => showToast(String(error)));
      }
    }

    const existing = historyRef.current.find(item =>
      connectionKey(item) === connectionKey({ username, host, port }));
    const sameAsSaved = !!saved
      && saved.username === username && saved.host === host && saved.port === port
      && saved.authType === authType;
    const record: SavedConnection = {
      name,
      host, port, username, authType,
      keyPath: authType === "key" ? keyPath : undefined,
      hasKeychainSecret: authType !== "agent" && (keychainSaved || (sameAsSaved && !!saved?.hasKeychainSecret)),
      group: existing?.group ?? saved?.group,
      favorite: existing?.favorite ?? saved?.favorite,
      order: existing?.order ?? saved?.order,
      lastUsed: Date.now(),
    };
    try {
      await updateSavedConnections(current =>
        [record, ...current.filter(item => connectionKey(item) !== connectionKey(record))]);
    } catch (error) {
      showToast(`Cannot save connections: ${error}`);
    }

    const config: SessionConfig = {
      id, name, host, port, username, authType,
      keyPath: authType === "key" ? keyPath : undefined,
      password: authType !== "agent" ? password : undefined,
    };
    setSessions(prev => [...prev, { id, name, homePath, connectedAt: Date.now(), config }]);
    setActiveId(id);
    setTab("terminal");
  }, [updateSavedConnections]);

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
      await updateSavedConnections(current =>
        current.filter(item => connectionKey(item) !== connectionKey(saved)));
      if (saved.hasKeychainSecret) {
        await invoke("keychain_delete", {
          username: saved.username, host: saved.host, port: saved.port,
        });
      }
    } catch (error) {
      showToast(`Cannot remove connection: ${error}`);
    }
  }, [updateSavedConnections]);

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
    }
    const activeTransfers = transfersRef.current.filter(item =>
      item.sessionId === id && (item.status === "waiting" || item.status === "transferring"));
    await Promise.allSettled(activeTransfers.map(item =>
      invoke("cancel_transfer", { transferId: item.id })));
    try { await invoke("ssh_disconnect", { id }); } catch { /* already closed */ }
    const remaining = sessionsRef.current.filter(item => item.id !== id);
    setSessions(remaining);
    setActiveId(current => current === id ? null : current);
  }, []);

  const resume = useCallback((id: string) => {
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
      ) : activeSession ? (
        <div className="m-workspace">
          <header className="m-topbar">
            <button className="m-topbar-back" onClick={() => setActiveId(null)} aria-label="Back to sessions">
              <ChevronLeft size={22} /> Sessions
            </button>
            <div className="m-topbar-title">
              <div className="m-topbar-name">{activeSession.name}</div>
              <div className="m-topbar-sub">
                {activeSession.config.username}@{activeSession.config.host}:{activeSession.config.port}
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

          <main className="m-content">
            {/* Keep the terminal mounted while other tabs are open so switching
                back preserves scrollback and avoids recreating xterm. */}
            <div className={`m-pane${tab === "terminal" ? " active" : ""}`} aria-hidden={tab !== "terminal"}>
              <MobileTerminal
                key={activeSession.id}
                session={activeSession.config}
                fontSize={settings.terminalFontSize}
                fontFamily={settings.terminalFontFamily}
                terminalBgColor={settings.terminalBgColor}
                terminalFgColor={settings.terminalFgColor}
              />
            </div>
            {tab === "files" && (
              <MobileFiles
                key={activeSession.id}
                sessionId={activeSession.id}
                homePath={activeSession.homePath}
                startTransfer={startTransfer}
              />
            )}
            {tab === "transfers" && (
              <MobileTransfers
                transfers={transfers}
                onCancel={id => void cancelTransfer(id)}
                onClearFinished={clearFinishedTransfers}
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
              onClick={() => setTab("files")}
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
      ) : (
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
            <button className="m-topbar-back" onClick={() => setShowTransfersSheet(false)} aria-label="Close transfers">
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
            />
          </div>
        </div>
      )}

      {hostKeyPrompt && (
        <HostKeyDialog probe={hostKeyPrompt} onAnswer={answerHostKeyPrompt} />
      )}

      <ToastHost />
    </div>
  );
}
