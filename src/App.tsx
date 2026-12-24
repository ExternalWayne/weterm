import { getCurrentWindow } from "@tauri-apps/api/window";
import { lazy, Suspense, useState, useEffect, useCallback, useRef, useMemo, startTransition } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { ask } from "@tauri-apps/plugin-dialog";
import { CircleDot, Columns2, History, LayoutGrid, Rows2, Square, ZoomIn, ZoomOut } from "lucide-react";
import type { SessionConfig, SavedConnection, FileEntry } from "./types";
import TopBar from "./components/TopBar";
import FileBrowser from "./components/FileBrowser";
import PathBar from "./components/PathBar";
import FileItemIcon from "./components/FileItemIcon";
import SshTerminal from "./components/SshTerminal";
import type { SshTerminalHandle } from "./components/SshTerminal";
import FileEditor from "./components/FileEditor";
import BottomBar from "./components/BottomBar";
import ResizeHandle from "./components/ResizeHandle";
import ActivityLog from "./components/ActivityLog";
import TaskPanel from "./components/TaskPanel";
import SettingsModal from "./components/SettingsModal";
import type { ActivityEntry, ActivityEntryData, AppSettings, CustomCommand, FileColumnWidths } from "./types";
import ConnectionPickerModal from "./components/ConnectionPickerModal";
import ConfirmReplaceModal from "./components/ConfirmReplaceModal";
import NamePromptModal from "./components/NamePromptModal";
import Notepad from "./components/Notepad";
import ToastHost from "./components/ToastHost";
import { progressStore, type ProgressData } from "./progressStore";
import { showToast } from "./toastStore";
import { Modal, useLast } from "./ui/spring";
import { connectionKey, uniqueFileName, shellQuote, parseTheme, COLOR_KEYS, normalizeHost, validateLocalFileName } from "./logic";
import {
  defaultMonoFontStack, isMacLike, joinLocalPath, localParentPath,
  pathBaseName, fileUriToPath, splitLocalPath,
} from "./platform";
import "./App.css";

const RecapPanel = lazy(() => import("./components/RecapPanel"));

export interface TransferItem {
  id: string; name: string; direction: "upload" | "download";
  written: number; total: number; speed: number; eta: number;
  status: "waiting" | "transferring" | "done" | "error" | "cancelled";
  error?: string;
  srcPath?: string; dstPath?: string;
  crossDir?: "to-top" | "to-bottom"; // cross-server transfer direction
  sessionId?: string; // which session this transfer belongs to
}

export interface StatusInfo {
  cpuPercent: string; memUsedGb: string; memTotalGb: string;
  loginTime: number; connectedSince: number;
}

interface TransferCompleteEvent {
  id: string; success: boolean; error: string;
}

interface HostKeyProbe {
  host: string;
  port: number;
  known: boolean;
  challengeId: string | null;
  keyType: string;
  fingerprint: string;
}

function parseHostKey(hostKey: string): { username: string; host: string; port: number } | null {
  const at = hostKey.lastIndexOf("@");
  if (at < 0) return null;
  const username = hostKey.slice(0, at);
  const rest = hostKey.slice(at + 1);
  const colon = rest.lastIndexOf(":");
  if (colon <= 0) return { username, host: rest, port: 22 };
  const port = Number(rest.slice(colon + 1));
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { username, host: rest, port: 22 };
  return { username, host: rest.slice(0, colon), port };
}

// Scratch slot for the currently highlighted drop-target row during a
// pointer drag; class-list mutations stay outside React's render flow.
const dropRowState: { last: HTMLElement | null } = { last: null };

export default function App() {
  const [sessions, setSessions] = useState<Map<string, SessionConfig>>(new Map());
  const [activeId, setActiveId] = useState<string | null>(null);
  const [history, setHistory] = useState<SavedConnection[]>([]);
  const [editor, setEditor] = useState<{ sessionId: string; path: string; name: string } | null>(null);
  const editorDirtyRef = useRef(false);
  const setEditorDirty = useCallback((dirty: boolean) => { editorDirtyRef.current = dirty; }, []);
  const openEditor = useCallback(async (sessionId: string, path: string) => {
    if (editorDirtyRef.current && !await ask("Discard unsaved changes before opening another file?", { title: "Unsaved changes", kind: "warning" })) return;
    editorDirtyRef.current = false;
    setEditor({ sessionId, path, name: pathBaseName(path) || path });
  }, []);
  const [transfers, setTransfers] = useState<TransferItem[]>([]);
  const [dragOver, setDragOver] = useState<"top" | "bottom" | null>(null);
  const [dragGhost, setDragGhost] = useState<{ x: number; y: number; label: string; count: number; isDirectory: boolean; isLink: boolean; overFolder?: boolean } | null>(null);
  const [termDragOver, setTermDragOver] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  /// Prefill connection form from history click (avoids window.prompt in webview)
  const [prefillConn, setPrefillConn] = useState<SavedConnection | null>(null);
  const [hostKeyPrompt, setHostKeyPrompt] = useState<HostKeyProbe | null>(null);
  const hostKeyDecisionRef = useRef<((accepted: boolean) => void) | null>(null);
  const [namePrompt, setNamePrompt] = useState<{
    title: string;
    label: string;
    initialValue: string;
    validate?: (value: string) => string | null;
    onSubmit: (value: string) => Promise<void>;
  } | null>(null);
  const lastNamePrompt = useLast(namePrompt);
  const dragClearRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /// WKWebView restricts getData() in drop events — capture payload during dragover
  const dragDataRef = useRef<string | null>(null);

  // ── Recap recording state ──
  interface RecapEvent { t: number; d: string; type: "output" | "input"; }
  const [recording, setRecording] = useState<{ sessionId: string; sessionName: string; startedAt: number; events: RecapEvent[] } | null>(null);
  const [recordingTick, setRecordingTick] = useState(0);
  const [showRecap, setShowRecap] = useState(false);
  const recordingRef = useRef(recording);
  const recordingStoppingRef = useRef(false);
  recordingRef.current = recording;
  useEffect(() => {
    const startedAt = recording?.startedAt;
    if (!startedAt) { setRecordingTick(0); return; }
    setRecordingTick(Date.now());
    const timer = setInterval(() => setRecordingTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [recording?.startedAt]);

  // ── Multi-line paste confirmation ──
  const [pendingPaste, setPendingPaste] = useState<{ text: string; resolve: (ok: boolean) => void } | null>(null);

  // ── Custom commands ──
  const [customCommands, setCustomCommands] = useState<CustomCommand[]>([]);
  const customCommandsRef = useRef<CustomCommand[]>([]);
  const commandsQueue = useRef<Promise<unknown>>(Promise.resolve());

  // ── Notepad height ──
  const [notepadHeight, setNotepadHeight] = useState<number | null>(null);

  // ── Resizable panel state ──
  const [sidebarWidth, setSidebarWidth] = useState(280);
  const [remoteHeight, setRemoteHeight] = useState<number | null>(null);
  const [activityLogWidth, setActivityLogWidth] = useState(260);
  const [commandLogHeight, setCommandLogHeight] = useState<number | null>(200);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const rightPanelRef = useRef<HTMLDivElement>(null);

  // ── Per-session state ──
  interface SessionState {
    remotePath: string;
    activity: ActivityEntry[];
    loginTime: number;
    connectedSince: number;
    hostKey: string;
    remoteCpu: string;        // remote server CPU%, "--" until first poll
    remoteMemGb: string;      // remote server used mem GB
    remoteMemTotalGb: string; // remote server total mem GB
  }
  const [sessionStates, setSessionStates] = useState<Record<string, SessionState>>({});
  const sessionRef = useRef(sessionStates);
  sessionRef.current = sessionStates;

  // System-wide CPU/memory (updated by polling, not per-session)
  const [cpuPercent, setCpuPercent] = useState("--");
  const [memUsedGb, setMemUsedGb] = useState("--");
  const [memTotalGb, setMemTotalGb] = useState("--");

  // Derived from active session
  const activeSession = activeId ? sessions.get(activeId) : null;
  const activeState = activeId ? sessionStates[activeId] : null;
  const remotePath = activeState?.remotePath ?? "/";
  const activityEntries = activeState?.activity ?? [];
  const hostKeyRef = useRef<string | null>(null);
  hostKeyRef.current = activeState?.hostKey ?? null;

  const statusInfo: StatusInfo = {
    cpuPercent: activeState ? activeState.remoteCpu : cpuPercent,
    memUsedGb: activeState ? activeState.remoteMemGb : memUsedGb,
    memTotalGb: activeState ? activeState.remoteMemTotalGb : memTotalGb,
    loginTime: activeState?.loginTime ?? 0,
    connectedSince: activeState?.connectedSince ?? 0,
  };

  // Tab numbering counter
  const tabCounterRef = useRef(0);
  const [tabNumbers, setTabNumbers] = useState<Record<string, number>>({});

  // ── Settings ──
  const DEFAULT_SETTINGS: AppSettings = {
    showCommandsTab: true, showTasksTab: true,
    maxSavedEntries: 10000, maxDisplayEntries: 50,
    showCpu: true, showMem: true, showLoginTime: true, showDuration: true,
    statusStyle: "text",
    theme: "light",
    fontFamily: "system-ui",
    uiFontFamily: "system-ui",
    terminalFontFamily: defaultMonoFontStack(),
    notepadFontFamily: defaultMonoFontStack(),
    terminalFontSize: 13, uiFontSize: 13, notepadFontSize: 11,
    showFileMeta: true,
    showFilePermissions: true, showFileOwner: true,
    showFileModified: true, showFileSize: true,
    fileColumnWidths: { perms: 68, owner: 48, modified: 60, size: 36 },
    showNotepadTab: true, notepadSavePath: "~/.weterm/notepad",
    activitySavePath: "~/.weterm/activity",
    showMonitorTab: false, monitorRefreshMs: 5000,
    monitorCpuAlert: 0, monitorMemAlert: 0, monitorAlertStreak: 3,
    terminalBgColor: "#000000", terminalFgColor: "#f5f5f7",
  };
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [showSettings, setShowSettings] = useState(false);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  // Collect transfer history for active session only (for TaskPanel history)
  const activeTransferHistory = useMemo(() => {
    if (!activeId) return [] as ActivityEntry[];
    const s = sessionStates[activeId];
    if (!s) return [] as ActivityEntry[];
    return s.activity
      .filter(e => e.type === "upload" || e.type === "download")
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, settings.maxDisplayEntries);
  }, [sessionStates, activeId, settings.maxDisplayEntries]);

  // Terminal refs (per-session) for pasting text from activity log / drag-drop
  const terminalRef = useRef<SshTerminalHandle>(null);
  const terminalRefs = useRef<Record<string, SshTerminalHandle | null>>({});
  const [terminalLayout, setTerminalLayout] = useState<"single" | "vertical" | "horizontal" | "grid">("single");
  const [termFontSizes, setTermFontSizes] = useState<Record<string, number>>({});

  // Remote clipboard for copy/paste
  const [remoteClipboard, setRemoteClipboard] = useState<{ path: string; name: string; sessionId: string; isDir: boolean } | null>(null);

  // ── Bottom panel (independent connection) ──
  type BottomConn = { type: "local" } | { type: "remote"; sessionId: string };
  const [bottomConn, setBottomConn] = useState<BottomConn>({ type: "local" });
  // Local (bottom panel) start folder: Desktop on macOS, the known Desktop
  // folder (or home) on Windows — resolved by the backend once at startup.
  const [bottomLocalPath, setBottomLocalPath] = useState<string | null>(null);
  // Resolved value for consumers; "" hides the local panel content until the
  // platform default folder arrives.
  const localDir = bottomLocalPath ?? "";
  // Remote path for bottom panel (when connected to a server)
  const bottomRemotePath = bottomConn.type === "remote"
    ? (sessionStates[bottomConn.sessionId]?.remotePath ?? "/")
    : "";
  const taskSessionId = activeId ?? (bottomConn.type === "remote" ? bottomConn.sessionId : null);
  const sessionTransfers = useMemo(() =>
    taskSessionId ? transfers.filter(t => t.sessionId === taskSessionId) : [],
    [transfers, taskSessionId]
  );

  // Sessions shown as terminal tabs/panes (bottom-panel-only session is hidden)
  const visibleSessions = useMemo(() =>
    Array.from(sessions.values()).filter(s => bottomConn.type !== "remote" || s.id !== bottomConn.sessionId),
  [sessions, bottomConn]);

  // ── Connection picker ──
  const [pickerPanel, setPickerPanel] = useState<"top" | "bottom" | null>(null);
  const lastPickerPanel = useLast(pickerPanel);

  // Pending cross-server transfers: dl_tid -> { upload info }
  const crossRef = useRef<Record<string, { targetSessionId: string; tmpPath: string; remoteDest: string; name: string; crossName: string; crossDir: "to-top" | "to-bottom"; isDir?: boolean }>>({});

  // Track upload transfer IDs -> temp file paths for cleanup on completion
  const uploadTempRef = useRef<Record<string, string>>({});
  // Throttle transfer progress to avoid UI stutter during high-speed transfers
  const tpBufferRef = useRef<Record<string, Partial<TransferItem>>>({});
  const tpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ── File conflict dialog ──
  interface ConflictState { fileName: string; copyName: string; onReplace: () => void; onRename: () => void; onCancel: () => void; }
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const lastConflict = useLast(conflict);
  const conflictQueue = useRef<Promise<unknown>>(Promise.resolve());
  const pendingPasteRef = useRef<typeof pendingPaste>(null);
  const prefillTarget = useRef<"top" | "bottom">("top");
  const settingsQueue = useRef<Promise<unknown>>(Promise.resolve());

  // Save activity history whenever entries change and we have a host key
  const saveActivityToHost = useCallback((entries: ActivityEntry[], hostKey: string) => {
    const parsed = parseHostKey(hostKey);
    if (!parsed) return;
    const { username, host, port } = parsed;
    const data: ActivityEntryData[] = entries.map(e => ({
      id: e.id, type: e.type, timestamp: e.timestamp, detail: e.detail,
    }));
    const basePath = settingsRef.current.activitySavePath || "~/.weterm/activity";
    invoke("save_activity_history", { basePath, host, username, port, entries: data }).catch(() => {});
  }, []);

  const handleSaveSettings = useCallback(async (s: AppSettings) => {
    setSettings(s);
    settingsRef.current = s;
    settingsQueue.current = settingsQueue.current.catch(() => {}).then(() => invoke("save_settings", { settings: s })).catch(e => showToast(`Settings could not be saved: ${e}`));
  }, []);

  const handleResetDefaults = useCallback(() => {
    handleSaveSettings(DEFAULT_SETTINGS);
    // Reset CSS variables to defaults
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.setAttribute("data-theme", "light");
  }, [handleSaveSettings]);

  // Persist file-list column widths after a drag-resize in the header
  const handleColumnWidthsChange = useCallback((w: FileColumnWidths) => {
    handleSaveSettings({ ...settingsRef.current, fileColumnWidths: w });
  }, [handleSaveSettings]);

  // Load initial data
  useEffect(() => {
    invoke<SavedConnection[]>("load_connections").then(h => { historyRef.current = h; setHistory(h); }).catch(e => showToast(`Cannot load saved connections: ${e}`));
    invoke<AppSettings>("load_settings").then(s => setSettings({ ...DEFAULT_SETTINGS, ...s })).catch(() => {});
    invoke<CustomCommand[]>("load_custom_commands").then(cmds => {
      customCommandsRef.current = cmds; setCustomCommands(cmds);
    }).catch(e => showToast(`Cannot load commands: ${e}`));
    // Local panel start folder: backend picks the platform-appropriate
    // Desktop folder (known-folder API on Windows, ~/Desktop on macOS).
    invoke<string>("get_default_local_dir").then(setBottomLocalPath).catch(() => setBottomLocalPath(isMacLike() ? "~/Desktop" : null));
  }, []);

  // CSS variable keys that custom theme can override (must match SettingsModal COLOR_VARS)
  const CUSTOM_COLOR_KEYS = COLOR_KEYS;

  // Apply theme & fonts from settings
  useEffect(() => {
    document.documentElement.style.setProperty("--ui-font-size", settings.uiFontSize + "px");
    document.documentElement.style.setProperty("--app-font", settings.uiFontFamily);

    // Resolve theme
    let resolved = settings.theme;
    if (resolved === "system") {
      resolved = window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    }
    document.documentElement.setAttribute("data-theme", resolved);

    for (const key of CUSTOM_COLOR_KEYS) document.documentElement.style.removeProperty(key);
    // Apply or clear custom colors
    if (settings.theme === "custom" && settings.customColors) {
      try {
        const colors = parseTheme(settings.customColors);
        for (const [key, val] of Object.entries(colors)) {
          document.documentElement.style.setProperty(key, val as string);
        }
      } catch {}
    } else {
      // Clear custom color overrides so dark/light/system themes work properly
      for (const key of CUSTOM_COLOR_KEYS) {
        document.documentElement.style.removeProperty(key);
      }
    }

    // Listen for system theme changes
    if (settings.theme === "system") {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      const handler = (e: MediaQueryListEvent) => {
        document.documentElement.setAttribute("data-theme", e.matches ? "dark" : "light");
      };
      mq.addEventListener("change", handler);
      return () => mq.removeEventListener("change", handler);
    }
  }, [settings.theme, settings.uiFontSize, settings.uiFontFamily, settings.terminalFontFamily, settings.notepadFontFamily, settings.customColors]);

  useEffect(() => {
    const unlisten = listen<TransferItem>("native-transfer-started", e => {
      const item = e.payload;
      setTransfers(prev => prev.some(existing => existing.id === item.id) ? prev : [...prev, item]);
    });
    return () => { unlisten.then(f => f()); };
  }, []);

  // Listen for transfer progress events.
  // Progress data (written/total/speed/eta) goes to the external progressStore
  // so only TaskPanel re-renders — NOT the entire App tree. React state is
  // only touched for structural changes (waiting → transferring status).
  useEffect(() => {
    const flush = () => {
      const updates = tpBufferRef.current;
      tpBufferRef.current = {};
      tpTimerRef.current = null;

      // 1. Write progress data to external store (TaskPanel subscribes)
      const progressUpdates: Record<string, ProgressData> = {};
      for (const [id, p] of Object.entries(updates)) {
        progressUpdates[id] = {
          written: (p as any).written ?? 0,
          total: (p as any).total ?? 0,
          speed: (p as any).speed ?? 0,
          eta: (p as any).eta ?? 0,
        };
      }
      progressStore.updateMany(progressUpdates);

      // 2. Only update React state for status transitions (waiting → transferring)
      //    and for fallback entries not yet registered.
      //    This avoids re-rendering the entire App tree on every progress tick.
      startTransition(() => {
        setTransfers(prev => {
          let changed = false;
          const next = prev.map(t => {
            const u = updates[t.id];
            if (!u) return t;
            if (t.status === "waiting") {
              changed = true;
              // Seed initial total from first progress event
              const total = (u as any).total ?? 0;
              return { ...t, status: "transferring" as const, total };
            }
            return t;
          }) as TransferItem[];
          // Fallback: add transfer items that arrived via progress before addTransfer.
          // Guard: require a "name" field to avoid resurrecting stale half-baked
          // payloads (e.g. a cross-server download just removed by transfer-complete).
          for (const [id, u] of Object.entries(updates)) {
            if (!prev.find(t => t.id === id) && (u as any).name && (u as any).total && (u as any).total > 0) {
              next.push(u as TransferItem);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      });
    };

    const unlisten = listen<TransferItem>("transfer-progress", (e) => {
      tpBufferRef.current[e.payload.id] = e.payload;
      if (!tpTimerRef.current) {
        tpTimerRef.current = setTimeout(flush, 500);
      }
    });
    return () => {
      unlisten.then(f => f());
      if (tpTimerRef.current) { clearTimeout(tpTimerRef.current); tpTimerRef.current = null; }
    };
  }, []);

  // Listen for transfer completion (from background threads)
  useEffect(() => {
    const unlisten = listen<TransferCompleteEvent>("transfer-complete", (e) => {
      const completedId = e.payload.id;
      setRefreshKey(k => k + 1);
      const pending = crossRef.current[completedId];
      const finalProgress = tpBufferRef.current[completedId] ?? progressStore.getSnapshot()[completedId];
      delete tpBufferRef.current[completedId];
      if (finalProgress) progressStore.update(completedId, { written: finalProgress.written ?? 0, total: finalProgress.total ?? 0, speed: 0, eta: 0 });
      const cancelled = !e.payload.success && /cancelled/i.test(e.payload.error);
      if (!e.payload.success && !cancelled) showToast(`Transfer failed: ${e.payload.error}`);
      if (e.payload.success) setRefreshKey(k => k + 1);

      if (pending && e.payload.success) {
        // Cross-server: download completed, now upload.
        delete crossRef.current[completedId];
        // Clean up pending progress data so the 500ms flush timer
        // doesn't resurrect this ID via the fallback (which would add
        // a partial TransferItem without name/direction/status → crash).
        delete tpBufferRef.current[completedId];
        progressStore.remove(completedId);

        const tid2 = crypto.randomUUID();
        const targetSid = pending.targetSessionId;
        const tmpPath = pending.tmpPath;
        const remoteDest = pending.remoteDest;
        const isDir = pending.isDir;
        const uploadItem: TransferItem = {
          id: tid2, name: pending.crossName || `${pending.tmpPath} → ${pending.remoteDest}`, direction: "upload",
          written: 0, total: 0, speed: 0, eta: 0, status: "waiting",
          srcPath: pending.tmpPath, dstPath: pending.remoteDest,
          crossDir: pending.crossDir,
          sessionId: pending.targetSessionId,
        };
        uploadTempRef.current[tid2] = tmpPath;

        // Atomically remove download + add upload in one state update.
        setTransfers(prev => {
          const filtered = prev.filter(t => t.id !== completedId);
          return [...filtered, uploadItem];
        });

        // Start the upload after a microtask delay so React commits the
        // state update above before the upload thread emits any events.
        // setTimeout(..., 0) runs in the next macrotask, which is after
        // React's microtask-based state commit.
        setTimeout(() => {
          if (isDir) {
            invoke("sftp_upload_dir", { id: targetSid, localPath: tmpPath, remotePath: remoteDest, transferId: tid2 })
              .catch(error => {
                showToast(`Transfer failed: ${error}`);
                delete uploadTempRef.current[tid2];
                setTransfers(prev => prev.map(t => t.id === tid2 ? { ...t, status: "error" } : t));
                invoke("local_delete", { path: tmpPath }).catch(() => {});
              });
          } else {
            invoke("sftp_upload", { id: targetSid, localPath: tmpPath, remotePath: remoteDest, transferId: tid2 })
              .catch(error => {
                showToast(`Transfer failed: ${error}`);
                delete uploadTempRef.current[tid2];
                setTransfers(prev => prev.map(t => t.id === tid2 ? { ...t, status: "error" } : t));
                invoke("local_delete", { path: tmpPath }).catch(() => {});
              });
          }
        }, 0);
      } else if (pending && !e.payload.success) {
        // Download failed — clean up
        delete crossRef.current[completedId];
        delete tpBufferRef.current[completedId];
        progressStore.remove(completedId);
        setTransfers(prev => prev.map(t => t.id === completedId ? { ...t, status: cancelled ? "cancelled" : "error", error: e.payload.error } : t));
        invoke("local_delete", { path: pending.tmpPath }).catch(() => {});
      } else {
        // Regular transfer completion (single-server download/upload),
        // or cross-server upload completion.
        setTransfers(prev => prev.map(t =>
          t.id === completedId
            ? { ...t, status: e.payload.success ? "done" : cancelled ? "cancelled" : "error", error: e.payload.error }
            : t
        ));
        // Clean up cross-server upload temp file immediately on completion
        const tmpPath = uploadTempRef.current[completedId];
        if (tmpPath) {
          delete uploadTempRef.current[completedId];
          // Always delete cached temp, whether upload succeeded or failed
          invoke("local_delete", { path: tmpPath }).catch(() => {});
          if (e.payload.success) {
            setRefreshKey(k => k + 1);
          }
        }
        // Keep failures visible; retain a bounded recent list without dropping active work.
        setTransfers(prev => {
          const finished = prev.filter(t => !["waiting", "transferring"].includes(t.status));
          const remove = new Set(finished.slice(0, -50).map(t => t.id));
          return prev.filter(t => !remove.has(t.id));
        });
      }
    });
    return () => { unlisten.then(f => f()); };
  }, []);

  useEffect(() => {
    const ids = new Set(transfers.map(t => t.id));
    for (const id of Object.keys(progressStore.getSnapshot())) if (!ids.has(id)) progressStore.remove(id);
  }, [transfers]);

  // Auto-save activity history when current session's entries change
  useEffect(() => {
    const hk = hostKeyRef.current;
    if (hk && activeId && activityEntries.length > 0) {
      const timer = setTimeout(() => {
        saveActivityToHost(activityEntries, hk);
      }, 500);
      return () => clearTimeout(timer);
    }
  }, [activityEntries, saveActivityToHost, activeId]);

  // Poll system info every 1 second (local machine)
  useEffect(() => {
    const poll = setInterval(async () => {
      try {
        const raw = await invoke<string>("get_system_info");
        const [cpu, mem, total] = raw.split("|");
        setCpuPercent(cpu || "--");
        setMemUsedGb(mem || "--");
        setMemTotalGb(total || "--");
      } catch { /* ignore */ }
    }, 1000);
    return () => clearInterval(poll);
  }, []);

  // Poll remote system info every 4 seconds for the active session
  useEffect(() => {
    if (!activeId) return;
    let cancelled = false;
    let busy = false;
    const pollRemote = async () => {
      if (cancelled || busy) return;
      busy = true;
      try {
        const raw = await invoke<string>("get_remote_system_info", { id: activeId });
        const [cpu, mem, total] = raw.split("|");
        if (!cancelled) {
          setSessionStates(prev => {
            const s = prev[activeId];
            if (!s) return prev;
            return { ...prev, [activeId]: { ...s, remoteCpu: cpu || "--", remoteMemGb: mem || "--", remoteMemTotalGb: total || "--" } };
          });
        }
      } catch { /* remote command may fail */ } finally { busy = false; }
    };
    pollRemote(); // fire immediately
    const timer = setInterval(pollRemote, 4000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [activeId]);

  const handleActivityDoubleClick = useCallback((entry: ActivityEntry) => {
    if (entry.type === "command") {
      // Paste command without executing — user presses Enter themselves
      terminalRef.current?.pasteText(entry.detail);
    } else if (activeSession) {
      // Generate SCP command from transfer detail: "srcPath → dstPath"
      const arrow = " → ";
      const idx = entry.detail.indexOf(arrow);
      const src = idx >= 0 ? entry.detail.slice(0, idx) : "";
      const dst = idx >= 0 ? entry.detail.slice(idx + arrow.length) : "";
      const conn = `${activeSession.username}@${activeSession.host}`;
      const scp = entry.type === "download"
        ? `scp -P ${activeSession.port} ${shellQuote(conn + ":" + src)} ${shellQuote(dst)}`
        : `scp -P ${activeSession.port} ${shellQuote(src)} ${shellQuote(conn + ":" + dst)}`;
      terminalRef.current?.pasteText(scp);
    }
  }, [activeSession]);

  // Use refs for stable callbacks — prevents cascading re-renders
  const historyRef = useRef(history);
  const connectionsQueue = useRef<Promise<unknown>>(Promise.resolve());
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

  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;

  const addTransfer = useCallback((item: TransferItem) => {
    setTransfers(prev => [...prev, { ...item, sessionId: item.sessionId ?? activeIdRef.current ?? undefined }]);
  }, []);

  const cancelTransfer = useCallback(async (id: string) => {
    try { await invoke("cancel_transfer", { transferId: id }); }
    catch (e) { showToast(`Could not cancel transfer: ${e}`); }

  }, []);

  // ── Resize handlers ──
  const getSidebarWidthBounds = useCallback(() => {
    const sidebar = sidebarRef.current;
    const layout = sidebar?.parentElement;
    if (!sidebar || !layout) return { min: 180, max: 500 };
    const style = getComputedStyle(layout);
    const paddingLeft = parseFloat(style.paddingLeft) || 0;
    const paddingRight = parseFloat(style.paddingRight) || 0;
    const contentWidth = layout.clientWidth - paddingLeft - paddingRight;
    const gap = parseFloat(style.columnGap) || 0;
    const visibleChildren = Array.from(layout.children).filter(child => {
      const rect = child.getBoundingClientRect();
      return getComputedStyle(child).display !== "none" && rect.width > 0;
    });
    const fixedWidth = visibleChildren.reduce((sum, child) => {
      if (child === sidebar || child.classList.contains("main-area")) return sum;
      return sum + child.getBoundingClientRect().width;
    }, 0);
    const totalGaps = gap * Math.max(0, visibleChildren.length - 1);
    const min = 180;
    const minMainWidth = 280;
    const max = Math.max(min, contentWidth - totalGaps - fixedWidth - minMainWidth);
    return { min, max };
  }, []);

  const handleSidebarResize = useCallback((delta: number) => {
    setSidebarWidth(prev => {
      const { min, max } = getSidebarWidthBounds();
      return Math.max(min, Math.min(max, prev + delta));
    });
  }, [getSidebarWidthBounds]);

  // Keep the sidebar width usable while the window or right panels change size.
  useEffect(() => {
    const sidebar = sidebarRef.current;
    const layout = sidebar?.parentElement;
    if (!sidebar || !layout) return;
    const clampSidebarWidth = () => {
      setSidebarWidth(prev => {
        const { min, max } = getSidebarWidthBounds();
        return Math.max(min, Math.min(max, prev));
      });
    };
    clampSidebarWidth();
    const observer = new ResizeObserver(clampSidebarWidth);
    observer.observe(layout);
    const rightPanels = layout.querySelector<HTMLElement>(".right-panels");
    if (rightPanels) observer.observe(rightPanels);
    return () => observer.disconnect();
  }, [getSidebarWidthBounds, settings.showCommandsTab, settings.showTasksTab, settings.showNotepadTab]);

  const handleRemoteResize = useCallback((delta: number) => {
    setRemoteHeight(prev => {
      const sidebar = sidebarRef.current;
      if (!sidebar) return prev;
      const sidebarH = sidebar.clientHeight;
      const remoteEl = sidebar.querySelector<HTMLElement>('.sidebar-section:first-child');
      const handleEl = sidebar.querySelector<HTMLElement>('.resize-handle.horizontal');
      const currentRemoteH = prev ?? (remoteEl?.clientHeight ?? sidebarH * 0.4);
      const handleH = handleEl?.offsetHeight ?? 10;
      const minPanel = 80;
      const maxRemote = Math.max(minPanel, sidebarH - minPanel - handleH);
      return Math.max(minPanel, Math.min(maxRemote, currentRemoteH + delta));
    });
  }, []);

  // Keep the dragged sidebar split inside bounds when the window is resized.
  useEffect(() => {
    const sidebar = sidebarRef.current;
    if (!sidebar) return;
    const clampRemoteHeight = () => {
      const sidebarH = sidebar.clientHeight;
      const handleEl = sidebar.querySelector<HTMLElement>('.resize-handle.horizontal');
      const handleH = handleEl?.offsetHeight ?? 10;
      const maxRemote = Math.max(80, sidebarH - 80 - handleH);
      setRemoteHeight(prev => prev === null ? null : Math.min(prev, maxRemote));
    };
    clampRemoteHeight();
    const observer = new ResizeObserver(clampRemoteHeight);
    observer.observe(sidebar);
    return () => observer.disconnect();
  }, []);

  const handleActivityLogResize = useCallback((delta: number) => {
    setActivityLogWidth(prev => Math.max(200, Math.min(Math.min(420, window.innerWidth * 0.35), prev - delta)));
  }, []);

  const handleCommandLogResize = useCallback((delta: number) => {
    setCommandLogHeight(prev => {
      const container = rightPanelRef.current;
      if (!container) return prev;
      const containerH = container.clientHeight;
      const cmdEl = container.querySelector<HTMLElement>('.activity-log');
      const currentCmdH = prev ?? (cmdEl?.clientHeight ?? containerH * 0.45);
      const maxCmd = containerH - 120;
      return Math.max(60, Math.min(maxCmd, currentCmdH + delta));
    });
  }, []);

  // ── Activity log callbacks ──
  const addActivityEntry = useCallback((type: ActivityEntry["type"], detail: string) => {
    const max = settingsRef.current.maxSavedEntries;
    const entry: ActivityEntry = { id: crypto.randomUUID(), type, timestamp: Date.now(), detail };
    setSessionStates(prev => {
      if (!activeId) return prev;
      const cur = prev[activeId]?.activity ?? [];
      return { ...prev, [activeId]: { ...prev[activeId], activity: [entry, ...cur].slice(0, max) } };
    });
  }, [activeId]);

  const addActivityFor = useCallback((sessionId: string, type: ActivityEntry["type"], detail: string) => {
    const max = settingsRef.current.maxSavedEntries;
    const entry: ActivityEntry = { id: crypto.randomUUID(), type, timestamp: Date.now(), detail };
    setSessionStates(prev => {
      const cur = prev[sessionId]?.activity ?? [];
      return { ...prev, [sessionId]: { ...prev[sessionId], activity: [entry, ...cur].slice(0, max) } };
    });
  }, []);

  const logActivity = useCallback((type: ActivityEntry["type"], detail: string) => {
    addActivityEntry(type, detail);
  }, [addActivityEntry]);

  // ── Custom command callbacks ──
  const persistCustomCommands = useCallback((next: CustomCommand[]) => {
    customCommandsRef.current = next;
    setCustomCommands(next);
    commandsQueue.current = commandsQueue.current.catch(() => {}).then(() =>
      invoke("save_custom_commands", { commands: next })
    ).catch(e => showToast(`Cannot save commands: ${e}`));
  }, []);

  const handleAddCustomCommand = useCallback((name: string, command: string) => {
    persistCustomCommands([...customCommandsRef.current, { id: crypto.randomUUID(), name, command }]);
  }, [persistCustomCommands]);

  const handleDeleteCustomCommand = useCallback((id: string) => {
    persistCustomCommands(customCommandsRef.current.filter(c => c.id !== id));
  }, [persistCustomCommands]);

  const handleDoubleClickCustomCommand = useCallback((cmd: CustomCommand) => {
    terminalRef.current?.pasteText(cmd.command);
  }, []);

  // ── Notepad resize handler ──
  const handleNotepadResize = useCallback((delta: number) => {
    setNotepadHeight(prev => {
      const container = rightPanelRef.current;
      if (!container) return prev;
      const containerH = container.clientHeight;
      const currentH = prev ?? 160;
      const maxH = containerH - 200;
      // Notepad is at bottom; handle is its TOP edge.
      // Drag DOWN (delta>0) → shorter; drag UP (delta<0) → taller.
      return Math.max(60, Math.min(maxH, currentH - delta));
    });
  }, []);

  const closeHostKeyPrompt = useCallback(() => {
    setHostKeyPrompt(null);
    const resolve = hostKeyDecisionRef.current;
    hostKeyDecisionRef.current = null;
    resolve?.(false);
  }, []);

  const answerHostKeyPrompt = useCallback((accepted: boolean) => {
    setHostKeyPrompt(null);
    const resolve = hostKeyDecisionRef.current;
    hostKeyDecisionRef.current = null;
    resolve?.(accepted);
  }, []);

  const handleConnect = useCallback(async (config: SessionConfig, setActive = true) => {
    const normalizedHost = normalizeHost(config.host);
    if (normalizedHost !== config.host) config = { ...config, host: normalizedHost };

    // Probe and display unknown host keys before any password/key/agent
    // authentication is sent. The Rust side persists only the exact key the
    // user confirms; the subsequent connection verifies it again.
    const hostKeyCheck = await invoke<HostKeyProbe>("ssh_probe_host_key", { host: config.host, port: config.port });
    if (!hostKeyCheck.known) {
      if (!hostKeyCheck.challengeId) throw new Error("Host-key confirmation is missing its challenge token");
      if (hostKeyDecisionRef.current) throw new Error("Another host-key confirmation is already open");
      const accepted = await new Promise<boolean>(resolve => {
        hostKeyDecisionRef.current = resolve;
        setHostKeyPrompt(hostKeyCheck);
      });
      await invoke("ssh_confirm_host_key", { challengeId: hostKeyCheck.challengeId, accept: accepted });
      if (!accepted) throw new Error("Connection cancelled; the host key was not saved");
    }

    const homePath = await invoke<string>("ssh_connect", {
      id: config.id, host: config.host, port: config.port,
      username: config.username,
      password: config.authType !== "agent" ? config.password : null,
      keyPath: config.authType === "key" ? config.keyPath : null,
    });
    const now = Date.now();
    const hostKey = `${config.username}@${config.host}:${config.port}`;

    setSessions(prev => new Map(prev).set(config.id, config));

    tabCounterRef.current += 1;
    const tabNum = tabCounterRef.current;
    setTabNumbers(prev => ({ ...prev, [config.id]: tabNum }));

    if (setActive) {
      setActiveId(config.id);
    }

    setPrefillConn(null);

    // Initialize per-session state
    setSessionStates(prev => ({
      ...prev,
      [config.id]: {
        remotePath: homePath,
        activity: [],
        loginTime: now,
        connectedSince: now,
        hostKey,
        remoteCpu: "--",
        remoteMemGb: "--",
        remoteMemTotalGb: "--",
      },
    }));

    // Per-host activity history: load previous commands/transfers for this host
    try {
      const prevData: ActivityEntryData[] = await invoke("load_activity_history", { basePath: settingsRef.current.activitySavePath || "~/.weterm/activity", host: config.host, username: config.username, port: config.port });
      if (prevData.length > 0) {
        const maxSaved = settingsRef.current.maxSavedEntries;
        const loaded = prevData.map(e => ({ ...e, type: e.type as ActivityEntry["type"] })) as ActivityEntry[];
        setSessionStates(prevS => {
          const s = prevS[config.id];
          if (!s) return prevS;
          const merged = [...s.activity, ...loaded].sort((a, b) => b.timestamp - a.timestamp);
          const seen = new Set<string>();
          const deduped = merged.filter(e => { if (seen.has(e.id)) return false; seen.add(e.id); return true; });
          return { ...prevS, [config.id]: { ...s, activity: deduped.slice(0, maxSaved) } };
        });
      }
    } catch { /* no history yet */ }

    // Save password to the OS credential store (Keychain / Credential Manager)
    let hasKeychainSecret = false;
    if (config.authType !== "agent" && config.password) {
      try { await invoke("keychain_save", { username: config.username, host: config.host, port: config.port, password: config.password }); hasKeychainSecret = true; }
      catch (e) { showToast(`Connected, but password could not be saved: ${e}`); }
    }

    await updateSavedConnections(cur => {
    const existing = cur.find(h => connectionKey(h) === connectionKey(config));
    const saved: SavedConnection = {
      name: config.name, host: config.host, port: config.port,
      username: config.username, authType: config.authType,
      keyPath: config.authType === "key" ? config.keyPath : undefined,
      hasKeychainSecret,
      group: config.group?.trim() || existing?.group,
      favorite: config.favorite ?? existing?.favorite,
      order: existing?.order,
      lastUsed: Date.now(),
    };
    const newHistory = [saved, ...cur.filter(h => connectionKey(h) !== connectionKey(config))];
    return newHistory;
    }).catch(e => showToast(`Cannot save connections: ${e}`));

    return homePath;
  }, [updateSavedConnections]);

  // Update a saved connection (edit nickname, password, host, etc.)
  const handleUpdateConnection = useCallback(async (old: SavedConnection, updated: SavedConnection, newPassword?: string) => {
    if (connectionKey(old) !== connectionKey(updated) && historyRef.current.some(h => connectionKey(h) === connectionKey(updated))) throw new Error("This connection already exists");
    const authChanged = old.authType !== updated.authType;
    let password = newPassword;
    if (!password && updated.authType !== "agent" && old.hasKeychainSecret && connectionKey(old) !== connectionKey(updated) && !authChanged) {
      password = await invoke<string>("keychain_get", { username: old.username, host: old.host, port: old.port });
    }
    if (password) await invoke("keychain_save", { username: updated.username, host: updated.host, port: updated.port, password });
    const keepOldSecret = !authChanged && old.authType !== "agent" && !!old.hasKeychainSecret;
    const saved = { ...updated, hasKeychainSecret: updated.authType !== "agent" && (!!password || keepOldSecret) };
    await updateSavedConnections(current => {
      if (connectionKey(old) !== connectionKey(updated) && current.some(h => connectionKey(h) === connectionKey(updated))) throw new Error("This connection already exists");
      return current.map(h => connectionKey(h) === connectionKey(old) ? saved : h);
    });
    if (old.hasKeychainSecret && (connectionKey(old) !== connectionKey(updated) || updated.authType === "agent" || (authChanged && !password))) {
      invoke("keychain_delete", { username: old.username, host: old.host, port: old.port }).catch(e => showToast(String(e)));
    }
  }, [updateSavedConnections]);

  // Delete a saved connection
  const handleDeleteConnection = useCallback(async (saved: SavedConnection) => {
    try {
      await updateSavedConnections(current => current.filter(h => connectionKey(h) !== connectionKey(saved)));
      if (saved.hasKeychainSecret) await invoke("keychain_delete", { username: saved.username, host: saved.host, port: saved.port });
    } catch (e) { showToast(`Cannot remove connection: ${e}`); }
  }, [updateSavedConnections]);

  // Persist drag-reordered session list from the picker
  const handleReorderHistory = useCallback((ordered: SavedConnection[]) => {
    const order = new Map(ordered.map(s => [connectionKey(s), s.order]));
    updateSavedConnections(current => current.map(s => order.has(connectionKey(s)) ? { ...s, order: order.get(connectionKey(s)) } : s))
      .catch(e => showToast(`Cannot save session order: ${e}`));
  }, [updateSavedConnections]);

  const stopRecording = useCallback(async () => {
    const rec = recordingRef.current;
    if (!rec || rec.events.length === 0) { recordingRef.current = null; setRecording(null); return true; }
    if (recordingStoppingRef.current) return false;
    recordingStoppingRef.current = true;
    // Compact before saving: merge consecutive same-type events within 200ms
    const compacted: RecapEvent[] = [];
    for (const e of rec.events) {
      const last = compacted[compacted.length - 1];
      if (last && last.type === e.type && e.t - last.t < 200) {
        compacted[compacted.length - 1] = { ...last, d: last.d + e.d };
      } else {
        compacted.push({ ...e });
      }
    }
    try {
      await invoke("save_recording", {
        id: rec.sessionId + "_" + rec.startedAt,
        name: rec.sessionName + " " + new Date(rec.startedAt).toLocaleString(),
        session: rec.sessionName,
        startedAt: rec.startedAt,
        events: compacted,
      });
    } catch (e) { recordingStoppingRef.current = false; showToast(`Recording could not be saved: ${e}`); return false; }
    recordingStoppingRef.current = false;
    if (recordingRef.current?.startedAt === rec.startedAt) { recordingRef.current = null; setRecording(null); }
    return true;
  }, []);

  const handleDisconnect = useCallback(async (id: string) => {
    if (editor?.sessionId === id && editorDirtyRef.current && !await ask("Discard unsaved remote file changes and disconnect?", { title: "Unsaved changes", kind: "warning" })) return;
    if (recordingRef.current?.sessionId === id && !await stopRecording()) return;
    // Save activity history one last time before disconnecting
    const ss = sessionRef.current[id];
    if (ss?.hostKey) {
      saveActivityToHost(ss.activity, ss.hostKey);
    }
    try { await invoke("ssh_disconnect", { id }); } catch (_) {}
    setSessions(prev => { const n = new Map(prev); n.delete(id); return n; });
    setSessionStates(prev => { const n = { ...prev }; delete n[id]; return n; });
    setTabNumbers(prev => { const n = { ...prev }; delete n[id]; return n; });
    setTermFontSizes(prev => { const n = { ...prev }; delete n[id]; return n; });
    if (activeId === id) {
      setActiveId(visibleSessions.find(s => s.id !== id)?.id ?? null);
    }
    // If bottom panel was connected to this session, revert to local
    setBottomConn(prev => prev.type === "remote" && prev.sessionId === id ? { type: "local" } : prev);
    if (editor?.sessionId === id) { editorDirtyRef.current = false; setEditor(null); }
  }, [activeId, saveActivityToHost, visibleSessions, editor, stopRecording]);

  const transfersRef = useRef(transfers); transfersRef.current = transfers;
  useEffect(() => {
    let disposed = false;
    let closing = false;
    const registration = getCurrentWindow().onCloseRequested(async event => {
      event.preventDefault();
      if (closing || disposed) return;
      closing = true;
      try {
        if (editorDirtyRef.current && !await ask("Discard unsaved remote file changes and close?", { title: "Unsaved changes", kind: "warning" })) return;
        if (transfersRef.current.some(t => t.status === "waiting" || t.status === "transferring") && !await ask("Stop active transfers and close Weterm?", { title: "Transfers in progress", kind: "warning" })) return;
        if (!await stopRecording()) return;
        await settingsQueue.current;
        await commandsQueue.current;
        await connectionsQueue.current;
        await Promise.allSettled(transfersRef.current.filter(t => t.status === "waiting" || t.status === "transferring").map(t => invoke("cancel_transfer", { transferId: t.id })));
        await getCurrentWindow().destroy();
      } catch (e) { showToast(`Cannot close window: ${e}`); }
      finally { closing = false; }
    });
    return () => { disposed = true; registration.then(unlisten => unlisten()).catch(() => {}); };
  }, [stopRecording]);

  // Keep terminalRef pointing at the active session's terminal in split mode
  useEffect(() => {
    terminalRef.current = terminalRefs.current[activeId ?? ""] ?? null;
  }, [activeId]);

  // ── Keyboard shortcuts ──
  useEffect(() => {
    const isMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.shiftKey || e.altKey) return;
      const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (!mod) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      const target = e.target as HTMLElement | null;
      if (target) {
        if (target.closest("input, textarea, select, [contenteditable='true'], .xterm")) return;
        if (target.isContentEditable) return;
      }

      // Cmd+, → open settings
      if (e.key === ",") { e.preventDefault(); setShowSettings(true); return; }

      // Only handle tab shortcuts when there are active sessions
      const sessionIds = visibleSessions.map(s => s.id);
      if (sessionIds.length === 0) return;

      // Cmd+W → close active tab
      if (e.key === "w" || e.key === "W") {
        e.preventDefault();
        if (activeId) handleDisconnect(activeId);
        return;
      }

      // Cmd+1-9 → switch to tab
      const num = parseInt(e.key);
      if (num >= 1 && num <= 9 && num <= sessionIds.length) {
        e.preventDefault();
        setActiveId(sessionIds[num - 1]);
        return;
      }

      // Cmd+[ → previous tab
      if (e.key === "[" && activeId) {
        e.preventDefault();
        const idx = sessionIds.indexOf(activeId);
        if (idx > 0) setActiveId(sessionIds[idx - 1]);
        return;
      }

      // Cmd+] → next tab
      if (e.key === "]" && activeId) {
        e.preventDefault();
        const idx = sessionIds.indexOf(activeId);
        if (idx >= 0 && idx < sessionIds.length - 1) setActiveId(sessionIds[idx + 1]);
        return;
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [visibleSessions, activeId, handleDisconnect]);

  // ── Connection picker callbacks ──
  const handlePickerConnect = useCallback(async (config: SessionConfig) => {
    if (pickerPanel !== "bottom") {
      await handleConnect(config, true);
    } else {
      // Bottom panel: connect without making it the active tab
      await handleConnect(config, false);
      setBottomConn({ type: "remote", sessionId: config.id });
    }
  }, [pickerPanel, handleConnect]);

  const handlePickerReconnect = useCallback(async (saved: SavedConnection) => {
    prefillTarget.current = pickerPanel === "bottom" ? "bottom" : "top";
    const config: SessionConfig = {
      id: crypto.randomUUID(), name: saved.name, host: saved.host, port: saved.port,
      username: saved.username, authType: saved.authType as SessionConfig["authType"], keyPath: saved.keyPath, group: saved.group,
    };
    try {
      if (saved.hasKeychainSecret && saved.authType !== "agent") {
        try {
          config.password = await invoke<string>("keychain_get", { username: saved.username, host: saved.host, port: saved.port });
        } catch (e) {
          throw new Error(`Saved password unavailable (${e}). Enter it once to migrate this connection.`);
        }
      }
      if (saved.authType === "password" && !config.password) throw new Error("Enter the connection password");
      await handlePickerConnect(config);
    } catch (e) {
      showToast(String(e)); setPrefillConn({ ...saved });
    }
  }, [handlePickerConnect, pickerPanel]);

  const handlePrefilledConnect = useCallback(async (config: SessionConfig) => {
    const bottom = prefillConn !== null && prefillTarget.current === "bottom";
    await handleConnect(config, !bottom);
    if (bottom) setBottomConn({ type: "remote", sessionId: config.id });
    prefillTarget.current = "top";
  }, [prefillConn, handleConnect]);

  const handlePickerLocal = useCallback(() => {
    if (pickerPanel === "top") {
      // Switch top panel to local — clear active session
      if (activeId) {
        setActiveId(null);
      }
    } else {
      // Switch bottom panel to local
      setBottomConn({ type: "local" });
    }
  }, [pickerPanel, activeId]);

  // Establish the replacement before releasing the old session, so a failed reconnect keeps the tab.
  const handleReconnectSession = useCallback(async (id: string) => {
    const session = sessions.get(id);
    if (!session) return;
    if (editor?.sessionId === id && editorDirtyRef.current && !await ask("Discard unsaved changes and reconnect?", { title: "Unsaved changes", kind: "warning" })) return;
    const targetPath = sessionStates[id]?.remotePath ?? "/";
    const newId = crypto.randomUUID();
    try {
      await handleConnect({ ...session, id: newId });
      if (editor?.sessionId === id) { editorDirtyRef.current = false; setEditor(null); }
      await handleDisconnect(id);
      setActiveId(newId);
      setSessionStates(prev => prev[newId] ? { ...prev, [newId]: { ...prev[newId], remotePath: targetPath } } : prev);
    } catch (e) { showToast(String(e)); }
  }, [sessions, sessionStates, handleConnect, handleDisconnect, editor]);

  // Clone tab: create a new connection with same settings and navigate to same path
  const handleCloneTab = useCallback(async (id: string) => {
    const session = sessions.get(id);
    if (!session) return;
    const targetPath = sessionStates[id]?.remotePath ?? "/";
    const config: SessionConfig = {
      ...session,
      id: crypto.randomUUID(),
      name: `${session.username}@${session.host}:${session.port}`,
    };
    try {
      await handleConnect(config);
      // Override remote path after connect sets it to home
      setSessionStates(prev => {
        const s = prev[config.id];
        if (!s) return prev;
        return { ...prev, [config.id]: { ...s, remotePath: targetPath } };
      });
    } catch (e) { showToast(String(e)); }
  }, [sessions, sessionStates, handleConnect]);

  // Remote file copy/paste (Fix 6)
  const handleRemoteCopy = useCallback((file: FileEntry) => {
    if (activeId) setRemoteClipboard({ path: file.path, name: file.name, sessionId: activeId, isDir: file.is_dir });
  }, [activeId]);

  const handleRemotePaste = useCallback(async () => {
    if (!remoteClipboard || !activeId) return;
    if (remoteClipboard.sessionId !== activeId) { showToast("Use Transfer to copy between servers"); return; }
    try {
      const normalize = (p: string) => {
        const collapsed = p.replace(/\/+/g, "/");
        return collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
      };
      const files = await invoke<FileEntry[]>("sftp_list_files", { id: activeId, path: remotePath });
      const name = uniqueFileName(remoteClipboard.name, new Set(files.map(f => f.name)), remoteClipboard.isDir);
      const destDir = normalize(remotePath);
      const dest = destDir === "/" ? `/${name}` : `${destDir}/${name}`;
      const srcPath = normalize(remoteClipboard.path);
      if (remoteClipboard.isDir && srcPath !== "/" && (dest === srcPath || dest.startsWith(srcPath + "/"))) {
        throw new Error("Cannot copy a folder inside itself");
      }
      await invoke("ssh_execute", { id: activeId, command: `cp -R ${shellQuote(remoteClipboard.path)} ${shellQuote(dest)}` });
      setRefreshKey(k => k + 1);
    } catch (e) { showToast(String(e)); }
  }, [remoteClipboard, activeId, remotePath]);

  // Navigate remote path (per-session)
  const handleNavigate = useCallback((p: string) => {
    if (!activeId) return;
    setSessionStates(prev => {
      const s = prev[activeId];
      if (!s) return prev;
      return { ...prev, [activeId]: { ...s, remotePath: p } };
    });
  }, [activeId]);

  // Navigate the bottom panel (remote session or local filesystem).
  const handleBottomNavigate = useCallback((p: string) => {
    if (bottomConn.type === "remote") {
      setSessionStates(prev => {
        const s = prev[bottomConn.sessionId];
        if (!s) return prev;
        return { ...prev, [bottomConn.sessionId]: { ...s, remotePath: p } };
      });
    } else {
      setBottomLocalPath(p);
    }
  }, [bottomConn]);

  // Returns the resolved filename (same or with " (copy)"), or null if cancelled
  const resolveConflict = useCallback(async (
    isRemote: boolean, sessionId: string | null,
    parentDir: string, fileName: string,
  ): Promise<string | null> => {
    let existingNames: Set<string>;
    try {
      const files = isRemote && sessionId
        ? await invoke<FileEntry[]>("sftp_list_files", { id: sessionId, path: parentDir })
        : await invoke<FileEntry[]>("local_list_files", { path: parentDir });
      existingNames = new Set(files.map(f => f.name));
      if (!files.some(f => f.name === fileName)) return fileName; // no conflict
    } catch (e) { showToast(`Cannot check destination: ${e}`); return null; }

    // Conflict exists — show modal and wait for user choice
    const result = conflictQueue.current.catch(() => {}).then(() => new Promise<string | null>((resolve) => {
      const copyName = uniqueFileName(fileName, existingNames);
      setConflict({
        fileName, copyName,
        onReplace: () => { setConflict(null); resolve(fileName); },
        onRename: () => { setConflict(null); resolve(copyName); },
        onCancel: () => { setConflict(null); resolve(null); },
      });
    }));
    conflictQueue.current = result;
    return result;
  }, []);

  // ── Context menu handlers (fire-and-forget transfers) ──
  const handleContextUpload = useCallback(async (file: FileEntry) => {
    if (!activeId) return;
    const resolvedName = await resolveConflict(true, activeId, remotePath, file.name);
    if (resolvedName === null) return;
    const tid = crypto.randomUUID();
    const dst = remotePath + "/" + resolvedName;
    addTransfer({ id: tid, name: `${file.path} → ${dst}`, direction: "upload", written: 0, total: 0, speed: 0, eta: 0, status: "waiting", srcPath: file.path, dstPath: dst });
    logActivity("upload", `${file.path} → ${dst}`);
    await new Promise(r => setTimeout(r, 0));
    if (file.is_dir) {
      invoke("sftp_upload_dir", { id: activeId, localPath: file.path, remotePath: dst, transferId: tid })
        .then(() => setRefreshKey(k => k + 1))
        .catch(error => setTransfers(prev => prev.map(t => t.id === tid ? { ...t, status: /cancelled/i.test(String(error)) ? "cancelled" : "error", error: String(error) } : t)));
    } else {
      invoke("sftp_upload", { id: activeId, localPath: file.path, remotePath: dst, transferId: tid })
        .then(() => setRefreshKey(k => k + 1))
        .catch(error => setTransfers(prev => prev.map(t => t.id === tid ? { ...t, status: /cancelled/i.test(String(error)) ? "cancelled" : "error", error: String(error) } : t)));
    }
  }, [activeId, remotePath, addTransfer, logActivity, resolveConflict]);

  const handleContextDownload = useCallback(async (file: FileEntry) => {
    if (!activeId) return;
    const resolvedName = localDir ? await resolveConflict(false, null, localDir, file.name) : null;
    if (resolvedName === null) return;
    const tid = crypto.randomUUID();
    const dst = joinLocalPath(localDir, resolvedName);
    addTransfer({ id: tid, name: `${file.path} → ${dst}`, direction: "download", written: 0, total: 0, speed: 0, eta: 0, status: "waiting", srcPath: file.path, dstPath: dst });
    logActivity("download", `${file.path} → ${dst}`);
    await new Promise(r => setTimeout(r, 0));
    if (file.is_dir) {
      invoke("sftp_download_dir", { id: activeId, remotePath: file.path, localPath: dst, transferId: tid })
        .then(() => setRefreshKey(k => k + 1))
        .catch(error => setTransfers(prev => prev.map(t => t.id === tid ? { ...t, status: /cancelled/i.test(String(error)) ? "cancelled" : "error", error: String(error) } : t)));
    } else {
      invoke("sftp_download", { id: activeId, remotePath: file.path, localPath: dst, transferId: tid })
        .then(() => setRefreshKey(k => k + 1))
        .catch(error => setTransfers(prev => prev.map(t => t.id === tid ? { ...t, status: /cancelled/i.test(String(error)) ? "cancelled" : "error", error: String(error) } : t)));
    }
  }, [activeId, localDir, addTransfer, logActivity, resolveConflict]);

  // ── Bottom remote panel handlers (mirrors top panel, uses bottomConn.sessionId) ──
  const handleBottomContextDownload = useCallback(async (file: FileEntry) => {
    if (bottomConn.type !== "remote") return;
    const resolvedName = localDir ? await resolveConflict(false, null, localDir, file.name) : null;
    if (resolvedName === null) return;
    const tid = crypto.randomUUID();
    const dst = joinLocalPath(localDir, resolvedName);
    addTransfer({ id: tid, name: `${file.path} → ${dst}`, direction: "download", written: 0, total: 0, speed: 0, eta: 0, status: "waiting", srcPath: file.path, dstPath: dst, sessionId: bottomConn.sessionId });
    logActivity("download", `${file.path} → ${dst}`);
    await new Promise(r => setTimeout(r, 0));
    if (file.is_dir) {
      invoke("sftp_download_dir", { id: bottomConn.sessionId, remotePath: file.path, localPath: dst, transferId: tid })
        .then(() => setRefreshKey(k => k + 1))
        .catch(error => setTransfers(prev => prev.map(t => t.id === tid ? { ...t, status: /cancelled/i.test(String(error)) ? "cancelled" : "error", error: String(error) } : t)));
    } else {
      invoke("sftp_download", { id: bottomConn.sessionId, remotePath: file.path, localPath: dst, transferId: tid })
        .then(() => setRefreshKey(k => k + 1))
        .catch(error => setTransfers(prev => prev.map(t => t.id === tid ? { ...t, status: /cancelled/i.test(String(error)) ? "cancelled" : "error", error: String(error) } : t)));
    }
  }, [bottomConn, localDir, addTransfer, logActivity, resolveConflict]);

  const handleBottomBatchDownload = useCallback(async (items: FileEntry[]) => {
    if (bottomConn.type !== "remote") return;
    const existingNames = await invoke<FileEntry[]>("local_list_files", { path: localDir })
      .then(r => new Set(r.map(f => f.name)))
      .catch(e => { showToast(`Cannot read destination: ${e}`); return null; });
    if (!existingNames) return;
    const getSafeName = (name: string, isDir = false) => uniqueFileName(name, existingNames, isDir);
    const pending: { tid: string; file: FileEntry; dst: string }[] = [];
    for (const f of items) {
      const tid = crypto.randomUUID();
      const dst = joinLocalPath(localDir, getSafeName(f.name, f.is_dir));
      addTransfer({ id: tid, name: `${f.path} → ${dst}`, direction: "download", written: 0, total: 0, speed: 0, eta: 0, status: "waiting", srcPath: f.path, dstPath: dst, sessionId: bottomConn.sessionId });
      logActivity("download", `${f.path} → ${dst}`);
      pending.push({ tid, file: f, dst });
    }
    for (const p of pending) {
      await new Promise(r => setTimeout(r, 0));
      if (p.file.is_dir) {
        invoke("sftp_download_dir", { id: bottomConn.sessionId, remotePath: p.file.path, localPath: p.dst, transferId: p.tid })
          .then(() => setRefreshKey(k => k + 1))
          .catch(error => setTransfers(prev => prev.map(t => t.id === p.tid ? { ...t, status: /cancelled/i.test(String(error)) ? "cancelled" : "error", error: String(error) } : t)));
      } else {
        invoke("sftp_download", { id: bottomConn.sessionId, remotePath: p.file.path, localPath: p.dst, transferId: p.tid })
          .then(() => setRefreshKey(k => k + 1))
          .catch(error => setTransfers(prev => prev.map(t => t.id === p.tid ? { ...t, status: /cancelled/i.test(String(error)) ? "cancelled" : "error", error: String(error) } : t)));
      }
    }
  }, [bottomConn, localDir, addTransfer, logActivity]);

  // ── Recap recording callbacks ──
  const handleRecordingData = useCallback((data: string, type: "output" | "input") => {
    const rec = recordingRef.current;
    if (!rec || recordingStoppingRef.current || type === "input") return;
    const t = Date.now() - rec.startedAt;
    // Merge if last event is same type and within 50ms
    setRecording(prev => {
      if (!prev) return prev;
      const events = [...prev.events];
      const last = events[events.length - 1];
      if (last && last.type === type && t - last.t < 50) {
        events[events.length - 1] = { ...last, d: last.d + data };
      } else {
        events.push({ t, d: data, type });
      }
      return { ...prev, events };
    });
  }, []);

  const startRecording = useCallback(() => {
    if (!activeSession || recordingRef.current) return;
    setRecording({
      sessionId: activeSession.id,
      sessionName: `${activeSession.username}@${activeSession.host}:${activeSession.port}`,
      startedAt: Date.now(),
      events: [],
    });
  }, [activeSession]);


  const handlePasteConfirm = useCallback((text: string) => {
    pendingPasteRef.current?.resolve(false);
    return new Promise<boolean>(resolve => { pendingPasteRef.current = { text, resolve }; setPendingPaste({ text, resolve }); });
  }, []);
  const confirmPaste = () => {
    pendingPaste?.resolve(true);
    pendingPasteRef.current = null; setPendingPaste(null);
  };
  const cancelPaste = () => {
    pendingPaste?.resolve(false);
    pendingPasteRef.current = null; setPendingPaste(null);
  };

  // ── MultiExec broadcast ──
  const handleMultiExec = useCallback(async (targets: SessionConfig[], command: string) => {
    const trimmed = command.trim();
    if (!trimmed || targets.length === 0) return;
    let ok = 0;
    for (const t of targets) {
      try {
        await invoke("ssh_terminal_write", { id: t.id, data: trimmed + "\r" });
        ok++;
      } catch { /* skip failed targets */ }
      addActivityFor(t.id, "command", `[MultiExec] ${t.username}@${t.host}:${t.port} → ${trimmed}`);
    }
    showToast(`Sent to ${ok}/${targets.length} sessions`, ok === targets.length ? "info" : undefined);
  }, [addActivityFor]);

  const handleContextDelete = useCallback(async (file: FileEntry, type: "remote" | "local") => {
    try {
      if (type === "remote") {
        await invoke("sftp_delete", { id: activeId, path: file.path });
      } else {
        await invoke("local_delete", { path: file.path });
      }
      setRefreshKey(k => k + 1);
    } catch (e) { showToast(String(e)); }
  }, [activeId]);

  const handleRemoteRename = useCallback((file: FileEntry) => {
    setNamePrompt({
      title: "Rename Remote Item",
      label: "New name",
      initialValue: file.name,
      onSubmit: async (newName) => {
        if (!newName || newName === file.name) return;
        const parent = localParentPath(file.path);
        const newPath = joinLocalPath(parent, newName);
        await invoke("sftp_rename", { id: activeId, oldPath: file.path, newPath });
        setRefreshKey(k => k + 1);
      },
    });
  }, [activeId]);

  const handleLocalRename = useCallback((file: FileEntry) => {
    setNamePrompt({
      title: "Rename Local Item",
      label: "New name",
      initialValue: file.name,
      validate: validateLocalFileName,
      onSubmit: async (newName) => {
        if (!newName || newName === file.name) return;
        const parent = localParentPath(file.path);
        const newPath = joinLocalPath(parent, newName);
        await invoke("local_rename", { oldPath: file.path, newPath });
        setRefreshKey(k => k + 1);
      },
    });
  }, []);

  const handleRemoteNewFolder = useCallback(() => {
    setNamePrompt({
      title: "New Remote Folder",
      label: "Folder name",
      initialValue: "",
      onSubmit: async (name) => {
        const path = remotePath === "/" ? "/" + name : remotePath + "/" + name;
        await invoke("sftp_create_dir", { id: activeId, path });
        setRefreshKey(k => k + 1);
      },
    });
  }, [activeId, remotePath]);

  const handleLocalNewFolder = useCallback(() => {
    setNamePrompt({
      title: "New Local Folder",
      label: "Folder name",
      initialValue: "",
      validate: validateLocalFileName,
      onSubmit: async (name) => {
        const path = joinLocalPath(localDir, name);
        await invoke("local_create_dir", { path });
        setRefreshKey(k => k + 1);
      },
    });
  }, [localDir]);

  const handleBottomRemoteRename = useCallback((file: FileEntry) => {
    if (bottomConn.type !== "remote") return;
    setNamePrompt({
      title: "Rename Remote Item",
      label: "New name",
      initialValue: file.name,
      onSubmit: async (newName) => {
        if (!newName || newName === file.name) return;
        const parent = localParentPath(file.path);
        const newPath = joinLocalPath(parent, newName);
        await invoke("sftp_rename", { id: bottomConn.sessionId, oldPath: file.path, newPath });
        setRefreshKey(k => k + 1);
      },
    });
  }, [bottomConn]);

  const handleBottomRemoteNewFolder = useCallback(() => {
    if (bottomConn.type !== "remote") return;
    setNamePrompt({
      title: "New Remote Folder",
      label: "Folder name",
      initialValue: "",
      onSubmit: async (name) => {
        const path = bottomRemotePath === "/" ? "/" + name : bottomRemotePath + "/" + name;
        await invoke("sftp_create_dir", { id: bottomConn.sessionId, path });
        setRefreshKey(k => k + 1);
      },
    });
  }, [bottomConn, bottomRemotePath]);

  // ── Batch multi-select handlers (two-phase: show all in Tasks, then start) ──
  // Each handler accepts mixed FileEntry[] (files + dirs) and routes to the right command per item.
  const startDownloadsTo = useCallback(async (items: FileEntry[], localDir: string) => {
    if (!activeId) return;
    const existingNames = await invoke<FileEntry[]>("local_list_files", { path: localDir })
      .then(r => new Set(r.map(f => f.name)))
      .catch(e => { showToast(`Cannot read destination: ${e}`); return null; });
    if (!existingNames) return;
    const getSafeName = (name: string, isDir = false) => uniqueFileName(name, existingNames, isDir);
    const pending: { tid: string; file: FileEntry; dst: string }[] = [];
    for (const f of items) {
      const tid = crypto.randomUUID();
      const dst = joinLocalPath(localDir, getSafeName(f.name, f.is_dir));
      addTransfer({ id: tid, name: `${f.path} → ${dst}`, direction: "download", written: 0, total: 0, speed: 0, eta: 0, status: "waiting", srcPath: f.path, dstPath: dst });
      logActivity("download", `${f.path} → ${dst}`);
      pending.push({ tid, file: f, dst });
    }
    for (const p of pending) {
      await new Promise(r => setTimeout(r, 0));
      if (p.file.is_dir) {
        invoke("sftp_download_dir", { id: activeId, remotePath: p.file.path, localPath: p.dst, transferId: p.tid })
          .then(() => setRefreshKey(k => k + 1))
          .catch(error => setTransfers(prev => prev.map(t => t.id === p.tid ? { ...t, status: /cancelled/i.test(String(error)) ? "cancelled" : "error", error: String(error) } : t)));
      } else {
        invoke("sftp_download", { id: activeId, remotePath: p.file.path, localPath: p.dst, transferId: p.tid })
          .then(() => setRefreshKey(k => k + 1))
          .catch(error => setTransfers(prev => prev.map(t => t.id === p.tid ? { ...t, status: /cancelled/i.test(String(error)) ? "cancelled" : "error", error: String(error) } : t)));
      }
    }
  }, [activeId, addTransfer, logActivity]);

  const handleBatchDownload = useCallback(async (items: FileEntry[], dest?: string) => {
    const target = dest ?? localDir;
    if (target) await startDownloadsTo(items, target);
  }, [localDir, startDownloadsTo]);

  /// Start an AppKit NSFilePromiseProvider drag on macOS. Finder supplies the
  /// actual destination URL when the user drops into any folder. On Windows
  /// the files are staged into a temp dir first and then dragged out as a
  /// real CF_HDROP via the OLE clipboard (start_windows_drag_out).
  const handleDragOutDownload = useCallback(async (files: FileEntry[]) => {
    if (files.length === 0) return;
    const sessionId = String((files[0] as FileEntry & { _src?: string })._src || "");
    if (!sessionId || sessionId === "local" || files.some(f => (f as FileEntry & { _src?: string })._src !== sessionId)) {
      showToast("Could not identify the remote session for drag download");
      return;
    }
    if (!isMacLike()) {
      // Windows: the backend stages the files synchronously, runs the modal
      // OLE drag loop, then cleans the staging folder up.
      const requests = files.map(file => ({
        remotePath: file.path,
        name: file.name,
        isDir: file.is_dir && !file.permissions.startsWith("l"),
        transferId: crypto.randomUUID(),
      }));
      try {
        await invoke("start_windows_drag_out", { sessionId, files: requests });
      } catch (error) {
        if (!/cancelled/i.test(String(error))) {
          showToast(`Could not start drag download: ${error}`);
        }
      }
      return;
    }
    const requests = files.map(file => ({
      remotePath: file.path,
      name: file.name,
      isDir: file.is_dir && !file.permissions.startsWith("l"),
      transferId: crypto.randomUUID(),
    }));
    try {
      await invoke("start_native_file_promise_drag", { sessionId, files: requests });
    } catch (error) {
      showToast(`Could not start Finder download: ${error}. Use Download to choose a local destination.`);
    }
  }, []);

  const handleBatchUpload = useCallback(async (items: FileEntry[], dest?: string) => {
    if (!activeId) return;
    const targetDir = dest ?? remotePath;
    const existingNames = await invoke<FileEntry[]>("sftp_list_files", { id: activeId, path: targetDir })
      .then(r => new Set(r.map(f => f.name)))
      .catch(e => { showToast(`Cannot read destination: ${e}`); return null; });
    if (!existingNames) return;
    const getSafeName = (name: string, isDir = false) => uniqueFileName(name, existingNames, isDir);
    const pending: { tid: string; file: FileEntry; dst: string }[] = [];
    for (const f of items) {
      const tid = crypto.randomUUID();
      const dst = targetDir + "/" + getSafeName(f.name, f.is_dir);
      addTransfer({ id: tid, name: `${f.path} → ${dst}`, direction: "upload", written: 0, total: 0, speed: 0, eta: 0, status: "waiting", srcPath: f.path, dstPath: dst });
      logActivity("upload", `${f.path} → ${dst}`);
      pending.push({ tid, file: f, dst });
    }
    for (const p of pending) {
      await new Promise(r => setTimeout(r, 0));
      if (p.file.is_dir) {
        invoke("sftp_upload_dir", { id: activeId, localPath: p.file.path, remotePath: p.dst, transferId: p.tid })
          .then(() => setRefreshKey(k => k + 1))
          .catch(error => setTransfers(prev => prev.map(t => t.id === p.tid ? { ...t, status: /cancelled/i.test(String(error)) ? "cancelled" : "error", error: String(error) } : t)));
      } else {
        invoke("sftp_upload", { id: activeId, localPath: p.file.path, remotePath: p.dst, transferId: p.tid })
          .then(() => setRefreshKey(k => k + 1))
          .catch(error => setTransfers(prev => prev.map(t => t.id === p.tid ? { ...t, status: /cancelled/i.test(String(error)) ? "cancelled" : "error", error: String(error) } : t)));
      }
    }
  }, [activeId, remotePath, addTransfer, logActivity]);

  // ── Cross-server transfer helpers ──
  // Generic: download from source server to temp, then auto-upload to target server
  // The transfer-complete listener handles the upload leg via crossRef
  const doCrossServerTransfer = useCallback(async (
    srcSessionId: string,
    srcPath: string,
    srcName: string,
    isDir: boolean,
    targetSessionId: string,
    targetRemotePath: string,
    targetName: string,
    crossDir: "to-top" | "to-bottom",
  ) => {
    const h = await invoke<string>("get_home_dir").catch(() => null);
    const tmpDir = joinLocalPath(h ?? (isMacLike() ? "/tmp" : "C:\\Windows\\Temp"), ".weterm", "cache", "transfer-" + crypto.randomUUID());
    try { await invoke("local_create_dir", { path: tmpDir }); } catch {}
    const resolvedName = await resolveConflict(true, targetSessionId, targetRemotePath, srcName);
    if (resolvedName === null) return;
    const tmpPath = joinLocalPath(tmpDir, resolvedName);
    const remoteDest = targetRemotePath + "/" + resolvedName;
    const crossName = `${srcPath} → ${remoteDest} (via ${targetName})`;
    const tid = crypto.randomUUID();
    addTransfer({
      id: tid, name: crossName, direction: "download",
      written: 0, total: 0, speed: 0, eta: 0, status: "waiting",
      srcPath: srcPath, dstPath: remoteDest, crossDir, sessionId: srcSessionId,
    });
    logActivity("download", `${srcPath} → ${remoteDest} (via temp)`);
    // Show as waiting briefly, then start
    await new Promise(r => setTimeout(r, 0));
    crossRef.current[tid] = {
      targetSessionId, tmpPath, remoteDest, name: resolvedName, crossName, crossDir, isDir,
    };
    if (isDir) {
      invoke("sftp_download_dir", { id: srcSessionId, remotePath: srcPath, localPath: tmpPath, transferId: tid })
        .catch(error => {
          showToast(`Transfer failed: ${error}`);
          delete crossRef.current[tid];
          setTransfers(prev => prev.map(t => t.id === tid ? { ...t, status: "error" } : t));
        });
    } else {
      invoke("sftp_download", { id: srcSessionId, remotePath: srcPath, localPath: tmpPath, transferId: tid })
        .catch(error => {
          showToast(`Transfer failed: ${error}`);
          delete crossRef.current[tid];
          setTransfers(prev => prev.map(t => t.id === tid ? { ...t, status: "error" } : t));
        });
    }
  }, [addTransfer, logActivity, resolveConflict]);

  // Cross-server from TOP remote → BOTTOM remote
  const handleTopCrossTransfer = useCallback(async (file: FileEntry) => {
    if (!activeId || bottomConn.type !== "remote") return;
    const targetName = sessions.get(bottomConn.sessionId)?.host || bottomConn.sessionId;
    await doCrossServerTransfer(activeId, file.path, file.name, file.is_dir,
      bottomConn.sessionId, bottomRemotePath, targetName, "to-bottom");
  }, [activeId, bottomConn, bottomRemotePath, sessions, doCrossServerTransfer]);

  // Cross-server from BOTTOM remote → TOP remote
  const handleBottomCrossTransfer = useCallback(async (file: FileEntry) => {
    if (!activeId || bottomConn.type !== "remote") return;
    const targetName = sessions.get(activeId)?.host || activeId;
    await doCrossServerTransfer(bottomConn.sessionId, file.path, file.name, file.is_dir,
      activeId, remotePath, targetName, "to-top");
  }, [activeId, bottomConn, remotePath, sessions, doCrossServerTransfer]);

  // Batch cross-server handlers (accept mixed files + dirs)
  const handleTopCrossTransferBatch = useCallback(async (items: FileEntry[], dest?: string) => {
    if (!activeId || bottomConn.type !== "remote") return;
    const targetName = sessions.get(bottomConn.sessionId)?.host || bottomConn.sessionId;
    const targetPath = dest ?? bottomRemotePath;
    const existingNames = await invoke<FileEntry[]>("sftp_list_files", { id: bottomConn.sessionId, path: targetPath })
      .then(r => new Set(r.map(f => f.name)))
      .catch(e => { showToast(`Cannot read destination: ${e}`); return null; });
    if (!existingNames) return;
    const getSafeName = (name: string, isDir = false) => uniqueFileName(name, existingNames, isDir);
    const pending: { file: FileEntry; tid: string; safeName: string }[] = [];
    for (const f of items) {
      const safeName = getSafeName(f.name, f.is_dir);
      const tid = crypto.randomUUID();
      addTransfer({
        id: tid, name: `${f.path} → ${targetPath}/${safeName} (via ${targetName})`,
        direction: "download", written: 0, total: 0, speed: 0, eta: 0, status: "waiting",
        srcPath: f.path, dstPath: targetPath + "/" + safeName, crossDir: "to-bottom", sessionId: activeId,
      });
      logActivity("download", `${f.path} → ${targetPath}/${safeName} (via temp)`);
      pending.push({ file: f, tid, safeName });
    }
    const h = await invoke<string>("get_home_dir").catch(() => null);
    const tmpDir = joinLocalPath(h ?? (isMacLike() ? "/tmp" : "C:\\Windows\\Temp"), ".weterm", "cache", "transfer-" + crypto.randomUUID());
    try { await invoke("local_create_dir", { path: tmpDir }); } catch {}
    for (const p of pending) {
      await new Promise(r => setTimeout(r, 0));
      const tmpPath = joinLocalPath(tmpDir, p.tid + "-" + p.safeName);
      crossRef.current[p.tid] = {
        targetSessionId: bottomConn.sessionId, tmpPath,
        remoteDest: targetPath + "/" + p.safeName,
        name: p.safeName,
        crossName: `${p.file.path} → ${targetPath}/${p.safeName} (via ${targetName})`,
        crossDir: "to-bottom" as const, isDir: p.file.is_dir,
      };
      if (p.file.is_dir) {
        invoke("sftp_download_dir", { id: activeId, remotePath: p.file.path, localPath: tmpPath, transferId: p.tid })
          .catch(error => {
            showToast(`Transfer failed: ${error}`);
            delete crossRef.current[p.tid];
            setTransfers(prev => prev.map(t => t.id === p.tid ? { ...t, status: "error" } : t));
          });
      } else {
        invoke("sftp_download", { id: activeId, remotePath: p.file.path, localPath: tmpPath, transferId: p.tid })
          .catch(error => {
            showToast(`Transfer failed: ${error}`);
            delete crossRef.current[p.tid];
            setTransfers(prev => prev.map(t => t.id === p.tid ? { ...t, status: "error" } : t));
          });
      }
    }
  }, [activeId, bottomConn, bottomRemotePath, sessions, addTransfer, logActivity]);

  const handleBottomCrossTransferBatch = useCallback(async (items: FileEntry[], dest?: string) => {
    if (!activeId || bottomConn.type !== "remote") return;
    const targetName = sessions.get(activeId)?.host || activeId;
    const targetPath = dest ?? remotePath;
    const existingNames = await invoke<FileEntry[]>("sftp_list_files", { id: activeId, path: targetPath })
      .then(r => new Set(r.map(f => f.name)))
      .catch(e => { showToast(`Cannot read destination: ${e}`); return null; });
    if (!existingNames) return;
    const getSafeName = (name: string, isDir = false) => uniqueFileName(name, existingNames, isDir);
    const pending: { file: FileEntry; tid: string; safeName: string }[] = [];
    for (const f of items) {
      const safeName = getSafeName(f.name, f.is_dir);
      const tid = crypto.randomUUID();
      addTransfer({
        id: tid, name: `${f.path} → ${targetPath}/${safeName} (via ${targetName})`,
        direction: "download", written: 0, total: 0, speed: 0, eta: 0, status: "waiting",
        srcPath: f.path, dstPath: targetPath + "/" + safeName, crossDir: "to-top" as const, sessionId: bottomConn.sessionId,
      });
      logActivity("download", `${f.path} → ${targetPath}/${safeName} (via temp)`);
      pending.push({ file: f, tid, safeName });
    }
    const h = await invoke<string>("get_home_dir").catch(() => null);
    const tmpDir = joinLocalPath(h ?? (isMacLike() ? "/tmp" : "C:\\Windows\\Temp"), ".weterm", "cache", "transfer-" + crypto.randomUUID());
    try { await invoke("local_create_dir", { path: tmpDir }); } catch {}
    for (const p of pending) {
      await new Promise(r => setTimeout(r, 0));
      const tmpPath = joinLocalPath(tmpDir, p.tid + "-" + p.safeName);
      crossRef.current[p.tid] = {
        targetSessionId: activeId, tmpPath,
        remoteDest: targetPath + "/" + p.safeName,
        name: p.safeName,
        crossName: `${p.file.path} → ${targetPath}/${p.safeName} (via ${targetName})`,
        crossDir: "to-top" as const, isDir: p.file.is_dir,
      };
      if (p.file.is_dir) {
        invoke("sftp_download_dir", { id: bottomConn.sessionId, remotePath: p.file.path, localPath: tmpPath, transferId: p.tid })
          .catch(error => {
            showToast(`Transfer failed: ${error}`);
            delete crossRef.current[p.tid];
            setTransfers(prev => prev.map(t => t.id === p.tid ? { ...t, status: "error" } : t));
          });
      } else {
        invoke("sftp_download", { id: bottomConn.sessionId, remotePath: p.file.path, localPath: tmpPath, transferId: p.tid })
          .catch(error => {
            showToast(`Transfer failed: ${error}`);
            delete crossRef.current[p.tid];
            setTransfers(prev => prev.map(t => t.id === p.tid ? { ...t, status: "error" } : t));
          });
      }
    }
  }, [activeId, bottomConn, remotePath, sessions, addTransfer, logActivity]);

  // ── Drag-and-drop ──

  /// Resolve file paths from text/uri-list (Finder drag-in) or DataTransfer files
  const resolveExternalPaths = useCallback(async (e: React.DragEvent): Promise<string[]> => {
    // Try text/uri-list first (most reliable across platforms)
    let uriList = "";
    try { uriList = e.dataTransfer.getData("text/uri-list"); } catch { /* WKWebView may block getData */ }
    if (uriList) {
      return uriList.split('\n')
        .map(u => u.trim())
        .filter(u => u.startsWith('file://'))
        .map(fileUriToPath)
        .filter(p => p && p !== '/' && !/^[A-Za-z]:[\\/]?$/.test(p));
    }
    // Fallback: try HTML5 File API (works in some WKWebView builds)
    try {
      if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        const paths: string[] = [];
        for (let i = 0; i < e.dataTransfer.files.length; i++) {
          const f = e.dataTransfer.files[i];
          // @ts-expect-error: webkitRelativePath or path may exist
          const p = f.path || f.webkitRelativePath || null;
          if (p) paths.push(p);
        }
        return paths;
      }
    } catch { /* fall through */ }
    return [];
  }, []);

  /// Shared Finder→Weterm upload logic used by both HTML5 drops and Tauri
  /// native file-drop events.
  const uploadExternalPaths = useCallback(async (targetPanel: "top" | "bottom", paths: string[]) => {
    if (!paths.length) return;
    // Avoid double-handling when both native and HTML5 drop events fire.
    const key = targetPanel + JSON.stringify(paths);
    const previous = (window as any).__weterm_last_ext_paths;
    if (previous?.key === key && Date.now() - previous.time < 800) return;
    (window as any).__weterm_last_ext_paths = { key, time: Date.now() };

    const items: FileEntry[] = [];
    for (const rawPath of paths) {
      try {
        const parts = splitLocalPath(rawPath);
        if (!parts) continue;
        const dirFiles = await invoke<FileEntry[]>("local_list_files", { path: parts.parent });
        const found = dirFiles.find((f: FileEntry) => f.name === parts.name);
        if (found) items.push(found);
      } catch { /* skip unresolvable files */ }
    }
    if (items.length === 0) { showToast("Could not read the dropped items"); return; }
    if (targetPanel === "bottom" && bottomConn.type === "local") {
      setBottomLocalPath(items[0].is_dir ? items[0].path : localParentPath(items[0].path));
      return;
    }

    if (targetPanel === "top" && activeId) {
      const existingNames = await invoke<FileEntry[]>("sftp_list_files", { id: activeId, path: remotePath })
        .then(r => new Set(r.map(f => f.name))).catch(e => { showToast(`Cannot read destination: ${e}`); return null; });
    if (!existingNames) return;
      const getSafeName = (name: string, isDir = false) => uniqueFileName(name, existingNames, isDir);
      for (const f of items) {
        const tid = crypto.randomUUID();
        const dst = remotePath + "/" + getSafeName(f.name, f.is_dir);
        addTransfer({ id: tid, name: `${f.path} → ${dst}`, direction: "upload", written: 0, total: 0, speed: 0, eta: 0, status: "waiting", srcPath: f.path, dstPath: dst });
        logActivity("upload", `${f.path} → ${dst}`);
        await new Promise(r => setTimeout(r, 0));
        if (f.is_dir) {
          invoke("sftp_upload_dir", { id: activeId, localPath: f.path, remotePath: dst, transferId: tid })
            .catch(error => setTransfers(prev => prev.map(t => t.id === tid ? { ...t, status: /cancelled/i.test(String(error)) ? "cancelled" : "error", error: String(error) } : t)));
        } else {
          invoke("sftp_upload", { id: activeId, localPath: f.path, remotePath: dst, transferId: tid })
            .catch(error => setTransfers(prev => prev.map(t => t.id === tid ? { ...t, status: /cancelled/i.test(String(error)) ? "cancelled" : "error", error: String(error) } : t)));
        }
      }
      setRefreshKey(k => k + 1);
      return;
    }

    if (targetPanel === "bottom" && bottomConn.type === "remote" && bottomConn.sessionId) {
      const existingNames = await invoke<FileEntry[]>("sftp_list_files", { id: bottomConn.sessionId, path: bottomRemotePath })
        .then(r => new Set(r.map(f => f.name))).catch(e => { showToast(`Cannot read destination: ${e}`); return null; });
    if (!existingNames) return;
      const getSafeName = (name: string, isDir = false) => uniqueFileName(name, existingNames, isDir);
      for (const f of items) {
        const tid = crypto.randomUUID();
        const dst = bottomRemotePath + "/" + getSafeName(f.name, f.is_dir);
        addTransfer({ id: tid, name: `${f.path} → ${dst}`, direction: "upload", written: 0, total: 0, speed: 0, eta: 0, status: "waiting", srcPath: f.path, dstPath: dst, sessionId: bottomConn.sessionId });
        logActivity("upload", `${f.path} → ${dst}`);
        await new Promise(r => setTimeout(r, 0));
        if (f.is_dir) {
          invoke("sftp_upload_dir", { id: bottomConn.sessionId, localPath: f.path, remotePath: dst, transferId: tid })
            .catch(error => setTransfers(prev => prev.map(t => t.id === tid ? { ...t, status: /cancelled/i.test(String(error)) ? "cancelled" : "error", error: String(error) } : t)));
        } else {
          invoke("sftp_upload", { id: bottomConn.sessionId, localPath: f.path, remotePath: dst, transferId: tid })
            .catch(error => setTransfers(prev => prev.map(t => t.id === tid ? { ...t, status: /cancelled/i.test(String(error)) ? "cancelled" : "error", error: String(error) } : t)));
        }
      }
      setRefreshKey(k => k + 1);
    }
  }, [activeId, remotePath, bottomConn, bottomRemotePath, addTransfer, logActivity]);

  /// Shared internal drop handler used by both HTML5 drop events and the
  /// pointer-drag fallback that bypasses WKWebView's blocked drop events.
  /// `dropRowPath` is the folder row under the cursor at drop time (if any);
  /// dropping onto a folder targets that folder and navigates into it.
  const handleInternalDroppedFiles = useCallback(async (targetPanel: "top" | "bottom", droppedFiles: any[], dropRowPath?: string | null) => {
    if (!droppedFiles.length) return;
    const items: FileEntry[] = droppedFiles.map(f => ({ ...f } as FileEntry));
    // Ignore drops onto a row that is itself part of the dragged payload.
    if (dropRowPath && items.some(f => f.path === dropRowPath)) dropRowPath = null;
    // Resolve the effective destination directories (folder-aware).
    const topDest = targetPanel === "top"
      ? (dropRowPath ?? remotePath)
      : (bottomConn.type === "remote" ? (dropRowPath ?? bottomRemotePath) : (dropRowPath ?? localDir));
    const bottomDest = bottomConn.type === "remote"
      ? (dropRowPath ?? bottomRemotePath)
      : (dropRowPath ?? localDir);
    const toDownload: FileEntry[] = [];
    const toUpload: FileEntry[] = [];
    const crossTB: FileEntry[] = [];
    const crossBT: FileEntry[] = [];

    for (const f of items) {
      const src: string = (f as any)._src || "";
      if (targetPanel === "top") {
        if (!activeId) continue;
        if (src === "local") {
          toUpload.push(f);
        } else if (src && bottomConn.type === "remote" && src === bottomConn.sessionId) {
          crossBT.push(f);
        }
      } else {
        if (src === activeId) {
          if (bottomConn.type === "remote") {
            crossTB.push(f);
          } else {
            toDownload.push(f);
          }
        } else if (src && bottomConn.type === "remote" && src === bottomConn.sessionId) {
          toDownload.push(f);
        }
      }
    }

    if (toUpload.length > 0) await handleBatchUpload(toUpload, targetPanel === "top" ? topDest : bottomDest);
    if (toDownload.length > 0) await handleBatchDownload(toDownload, bottomDest);
    if (crossTB.length > 0) await handleTopCrossTransferBatch(crossTB, bottomDest);
    if (crossBT.length > 0) await handleBottomCrossTransferBatch(crossBT, topDest);

    // Dropping onto a folder row navigates into it so the user sees the result.
    if (dropRowPath) {
      if (targetPanel === "top") {
        handleNavigate(dropRowPath);
      } else {
        handleBottomNavigate(dropRowPath);
      }
    }

    (window as any).__weterm_pending_download = null;
    setRefreshKey(k => k + 1);
  }, [activeId, bottomConn, remotePath, bottomRemotePath, localDir, handleNavigate, handleBottomNavigate, handleBatchUpload, handleBatchDownload, handleTopCrossTransferBatch, handleBottomCrossTransferBatch]);

  const handleDragOverZone = useCallback((zone: "top" | "bottom", e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
    if (dragClearRef.current) { clearTimeout(dragClearRef.current); dragClearRef.current = null; }
    // WKWebView: getData may be restricted in drop events — capture payload during dragover
    let raw = "";
    try { raw = e.dataTransfer.getData("text/plain"); } catch { /* WKWebView may block getData */ }
    if (raw) {
      dragDataRef.current = raw;
      // Re-populate __weterm_drag from text/plain if it was cleared by dragleave
      if (!(window as any).__weterm_drag) {
        if (raw.startsWith("weterm-batch:")) {
          try { (window as any).__weterm_drag = JSON.parse(raw.slice("weterm-batch:".length)); } catch {}
        } else if (raw.startsWith("weterm:")) {
          try { (window as any).__weterm_drag = [JSON.parse(raw.slice(7))]; } catch {}
        }
      }
    }
    // Detect Finder drag-in: store URI list for drop handler
    let uriList = "";
    try { uriList = e.dataTransfer.getData("text/uri-list"); } catch { /* ignore */ }
    if (uriList) (window as any).__weterm_ext_uris = uriList;
    setDragOver(zone);
  }, []);

  const handleDragLeaveZone = useCallback(() => {
    dragClearRef.current = setTimeout(() => { setDragOver(null); dragDataRef.current = null; delete (window as any).__weterm_ext_uris; }, 150);
  }, []);

  // Tauri native file drop events: reliable Finder drag-in even when WKWebView
  // blocks HTML5 dataTransfer access.
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    const zoneFromPoint = (pos: { x: number; y: number }): "top" | "bottom" | null => {
      const x = pos.x / (window.devicePixelRatio || 1);
      const y = pos.y / (window.devicePixelRatio || 1);
      const el = document.elementFromPoint(x, y);
      const zone = el?.closest?.("[data-drop-zone]");
      const value = zone?.getAttribute("data-drop-zone");
      return value === "top" || value === "bottom" ? value : null;
    };

    getCurrentWebview().onDragDropEvent((event) => {
      const p = event.payload;
      if (p.type === "enter" || p.type === "over") {
        const zone = zoneFromPoint(p.position);
        if (zone) setDragOver(zone);
      } else if (p.type === "drop") {
        const zone = zoneFromPoint(p.position);
        setDragOver(null);
        if (zone && p.paths.length > 0) {
          uploadExternalPaths(zone, p.paths);
        }
      } else if (p.type === "leave") {
        setDragOver(null);
      }
    }).then(fn => { if (disposed) fn(); else unlisten = fn; }).catch(() => {});

    return () => { disposed = true; unlisten?.(); };
  }, [uploadExternalPaths]);

  // Pointer-based in-app drag fallback. Tauri's native file-drop handler
  // intercepts drops while dragDropEnabled is true, which can suppress
  // WKWebView HTML5 drop events, so internal transfers use pointer events.
  useEffect(() => {
    let clickSuppressTimer: ReturnType<typeof setTimeout> | null = null;
    const markJustDragged = () => {
      (window as any).__weterm_just_dragged = true;
      if (clickSuppressTimer) clearTimeout(clickSuppressTimer);
      clickSuppressTimer = setTimeout(() => { (window as any).__weterm_just_dragged = false; }, 300);
    };
    const clearDrag = () => {
      (window as any).__weterm_custom_drag = null;
      delete (window as any).__weterm_drag;
      (window as any).__weterm_pending_download = null;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      document.body.style.webkitUserSelect = "";
      document.documentElement.classList.remove("drag-active");
      if (dropRowState.last) { dropRowState.last.classList.remove("drop-target"); dropRowState.last = null; }
      setDragGhost(null);
      setDragOver(null);
    };
    const onMove = (e: PointerEvent) => {
      const c = (window as any).__weterm_custom_drag;
      if (!c) return;
      if (!c.moved && Math.hypot(e.clientX - c.startX, e.clientY - c.startY) > 6) {
        c.moved = true;
      }
      if (c.moved) {
        e.preventDefault();
        markJustDragged();
        document.documentElement.classList.add("drag-active");
        document.body.style.cursor = "grabbing";
        document.body.style.userSelect = "none";
        document.body.style.webkitUserSelect = "none";
        const el = document.elementFromPoint(e.clientX, e.clientY);
        const zone = el?.closest?.("[data-drop-zone]")?.getAttribute("data-drop-zone");
        setDragOver(zone === "top" || zone === "bottom" ? zone : null);
        // Highlight the exact folder row under the cursor as the drop target.
        const rowEl = el?.closest?.(".fb-row[data-row-path]") as HTMLElement | null;
        const rowPath = rowEl?.getAttribute("data-row-path") ?? null;
        if (rowEl) {
          rowEl.classList.add("drop-target");
          if (dropRowState.last && dropRowState.last !== rowEl) dropRowState.last.classList.remove("drop-target");
          dropRowState.last = rowEl;
        } else if (dropRowState.last) {
          dropRowState.last.classList.remove("drop-target");
          dropRowState.last = null;
        }
        c.dropRowPath = rowPath;
        const payload = (window as any).__weterm_drag as any[] | undefined;
        const first = payload?.[0];
        setDragGhost({
          x: e.clientX + 14, y: e.clientY + 14,
          label: first?.name || "Drag", count: payload?.length ?? 0,
          isDirectory: !!first?.is_dir, isLink: !!first?.permissions?.startsWith("l"),
          overFolder: !!rowPath,
        });

        // Initiate a real AppKit file-promise drag at the window boundary.
        // Finder chooses the drop directory and supplies its destination URL.
        if (
          !c.nativeStarted &&
          (e.clientX <= 0 || e.clientY <= 0 ||
            e.clientX >= window.innerWidth - 1 || e.clientY >= window.innerHeight - 1)
        ) {
          const pending = (window as any).__weterm_pending_download as FileEntry[] | undefined;
          if (pending?.length) {
            c.nativeStarted = true;
            void handleDragOutDownload([...pending]).finally(clearDrag);
          }
        }
      }
    };

    const onUp = (e: PointerEvent) => {
      const c = (window as any).__weterm_custom_drag;
      if (!c) return;
      if (c.moved) {
        markJustDragged();
        const el = document.elementFromPoint(e.clientX, e.clientY);
        const zone = el?.closest?.("[data-drop-zone]")?.getAttribute("data-drop-zone") as "top" | "bottom" | "terminal" | "notepad" | null;
        const payload = (window as any).__weterm_drag;
        if (zone && Array.isArray(payload) && payload.length) {
          if (zone === "terminal") {
            const first = payload[0] as FileEntry | undefined;
            if (first?.path) {
              const id = el?.closest("[data-terminal-session]")?.getAttribute("data-terminal-session");
              if (id) terminalRefs.current[id]?.pasteText(payload.map((f: FileEntry) => shellQuote(f.path)).join(" ") + " ");
            }
          } else if (zone === "notepad") {
            const el2 = document.querySelector(".notepad-wrap");
            if (el2) {
              el2.dispatchEvent(new CustomEvent("weterm-pointer-drop", { detail: payload }));
            }
          } else {
            handleInternalDroppedFiles(zone, payload, c.dropRowPath);
          }
        }
      }
      clearDrag();
    };

    const onLeave = () => clearDrag();
    const onDocMouseOut = (e: MouseEvent) => {
      if (!e.relatedTarget) clearDrag();
    };

    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onUp);
    document.addEventListener("mouseleave", onLeave);
    window.addEventListener("blur", clearDrag);
    document.addEventListener("pointercancel", clearDrag);
    document.addEventListener("mouseout", onDocMouseOut);
    return () => {
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onUp);
      document.removeEventListener("mouseleave", onLeave);
      window.removeEventListener("blur", clearDrag);
      document.removeEventListener("pointercancel", clearDrag);
      document.removeEventListener("mouseout", onDocMouseOut);
      if (clickSuppressTimer) clearTimeout(clickSuppressTimer);
    };
  }, [handleInternalDroppedFiles, handleDragOutDownload]);

  const handleDrop = useCallback(async (targetPanel: "top" | "bottom", e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(null);

    // ═══ Handle external file drops from macOS Finder ═══
    const extPaths = await resolveExternalPaths(e);
    if (extPaths.length > 0) {
      await uploadExternalPaths(targetPanel, extPaths);
      delete (window as any).__weterm_ext_uris;
      return;
    }

    // ═══ Handle internal Weterm drag-and-drop (between panels) ═══
    let raw = "";
    try { raw = e.dataTransfer.getData("text/plain"); } catch { /* WKWebView may block getData */ }
    raw = raw || dragDataRef.current || "";
    dragDataRef.current = null;
    delete (window as any).__weterm_ext_uris;
    if (!raw) return;

    // Parse drag payload — single file or batch
    let droppedFiles: any[] = [];
    if (raw.startsWith("weterm-batch:")) {
      try { droppedFiles = JSON.parse(raw.slice("weterm-batch:".length)); } catch { /* fall through */ }
    } else if (raw.startsWith("weterm:")) {
      try { droppedFiles = [JSON.parse(raw.slice(7))]; } catch { /* fall through */ }
    }
    if (!droppedFiles.length && (window as any).__weterm_drag) {
      droppedFiles = (window as any).__weterm_drag;
    }
    // Clean up window payload
    delete (window as any).__weterm_drag;
    if (!droppedFiles.length) return;

    await handleInternalDroppedFiles(targetPanel, droppedFiles);
  }, [resolveExternalPaths, uploadExternalPaths, handleInternalDroppedFiles]);

  const handleBatchDeleteRemote = useCallback(async (files: FileEntry[], sessionId: string) => {
    try {
      for (const f of files) {
        await invoke("sftp_delete", { id: sessionId, path: f.path });
      }
      setRefreshKey(k => k + 1);
    } catch (e) { showToast(String(e)); }
  }, []);

  const handleBatchDeleteLocal = useCallback(async (files: FileEntry[]) => {
    try {
      for (const f of files) {
        await invoke("local_delete", { path: f.path });
      }
      setRefreshKey(k => k + 1);
    } catch (e) { showToast(String(e)); }
  }, []);

  const renderTerminalPane = (s: SessionConfig) => {
    const isActive = s.id === activeId;
    const isRec = recording?.sessionId === s.id;
    const paneFontSize = termFontSizes[s.id] ?? settings.terminalFontSize;
    const adjustFont = (delta: number) => {
      setTermFontSizes(prev => ({ ...prev, [s.id]: Math.max(8, Math.min(32, (prev[s.id] ?? settings.terminalFontSize) + delta)) }));
    };
    return (
      <div key={s.id} data-terminal-session={s.id} className={`term-pane${isActive ? " active" : ""}`}
        style={terminalLayout === "single" && !isActive ? { display: "none" } : undefined}
        onFocusCapture={() => setActiveId(s.id)} onPointerDown={() => setActiveId(s.id)}>
        <div className="term-pane-head" onClick={() => setActiveId(s.id)} title="Click to make active">
          <span className="dot" />
          <span className="term-pane-name">{s.name}</span>
          {s.name !== `${s.username}@${s.host}:${s.port}` && (
            <span className="term-pane-host">{s.username}@{s.host}:{s.port}</span>
          )}
          <span className="term-pane-zoom" onClick={e => e.stopPropagation()}>
            <button onClick={() => adjustFont(-1)} title="Decrease terminal font size" aria-label="Zoom out"><ZoomOut size={11} /></button>
            <span className="term-pane-size">{paneFontSize}</span>
            <button onClick={() => adjustFont(1)} title="Increase terminal font size" aria-label="Zoom in"><ZoomIn size={11} /></button>
          </span>
          {isRec && <span className="term-pane-rec" title="Recording this session" />}
        </div>
        <div
          className={`term-pane-body ${termDragOver ? "drag-over" : ""}`}
          data-drop-zone="terminal"
          onDragEnter={e => { e.preventDefault(); setTermDragOver(true); }}
          onDragOver={e => {
            e.preventDefault();
            e.dataTransfer.dropEffect = "copy";
            let raw = "";
            try { raw = e.dataTransfer.getData("text/plain"); } catch { /* WKWebView may block getData */ }
            if (raw) dragDataRef.current = raw;
          }}
          onDragLeave={e => {
            if (e.currentTarget === e.target || !e.currentTarget.contains(e.relatedTarget as Node)) {
              setTermDragOver(false);
            }
          }}
          onDrop={e => {
            setTermDragOver(false);
            e.preventDefault();
            let raw = "";
            try { raw = e.dataTransfer.getData("text/plain"); } catch { /* WKWebView may block getData */ }
            if (!raw) raw = dragDataRef.current || "";
            dragDataRef.current = null;
            let payload: any[] = [];
            if (raw.startsWith("weterm-batch:")) {
              try { const arr = JSON.parse(raw.slice("weterm-batch:".length)); if (Array.isArray(arr)) payload = arr; } catch {}
            } else if (raw.startsWith("weterm:")) {
              try { const item = JSON.parse(raw.slice(7)); if (item) payload = [item]; } catch {}
            }
            if (!payload.length && (window as any).__weterm_drag) {
              const d = (window as any).__weterm_drag;
              payload = Array.isArray(d) ? d : d?.path ? [d] : [];
            }
            delete (window as any).__weterm_drag;
            (window as any).__weterm_pending_download = null;
            const paths = payload.map((f: any) => f?.path).filter((p: unknown): p is string => typeof p === "string" && p.length > 0);
            if (paths.length) terminalRefs.current[s.id]?.pasteText(paths.map(p => shellQuote(p)).join(" ") + " ");
          }}
        >
          <SshTerminal
            session={s}
            ref={el => {
              terminalRefs.current[s.id] = el;
              if (isActive) terminalRef.current = el;
            }}
            onCommand={(cmd) => addActivityFor(s.id, "command", cmd)}
            fontSize={paneFontSize}
            fontFamily={settings.terminalFontFamily}
            onFontSizeChange={(size) => setTermFontSizes(prev => ({ ...prev, [s.id]: size }))}
            isRecording={isRec}
            onRecordingData={handleRecordingData}
            onPasteConfirm={handlePasteConfirm}
            terminalBgColor={settings.terminalBgColor}
            terminalFgColor={settings.terminalFgColor}
          />
        </div>
      </div>
    );
  };

  return (
    <div className="app">
      <TopBar
        sessions={Array.from(sessions.values()).filter(s => bottomConn.type !== "remote" || s.id !== bottomConn.sessionId)}
        tabNumbers={tabNumbers}
        activeId={activeId}
        prefillConn={prefillConn}
        history={history}
        onConnect={handlePrefilledConnect}
        onDismissPrefill={() => { setPrefillConn(null); prefillTarget.current = "top"; }}
        onSelect={setActiveId}
        onClose={handleDisconnect}
        onOpenSettings={() => setShowSettings(true)}
        onReconnect={handleReconnectSession}
        onReconnectSaved={handlePickerReconnect}
        onCloneTab={handleCloneTab}
        onDeleteConnection={handleDeleteConnection}
        onMultiExec={handleMultiExec}
      />
      <div className="main-layout">
        <div className="sidebar" ref={sidebarRef} style={{ width: sidebarWidth }}>
          {/* ── Top panel (drives terminal) ── */}
          <div className="sidebar-section" style={remoteHeight !== null ? { flex: `0 0 ${remoteHeight}px` } : { flex: 1 }}>
            <div className="sidebar-section-header cp-header" onClick={e => { if (!(e.target as HTMLElement).closest(".path-bar")) setPickerPanel("top"); }}>
              <div className="cp-header-row1" title={activeSession ? `${activeSession.username}@${activeSession.host} — click to change connection` : "Click to change connection"}>
                <span className="cp-header-dot cp-dot-top" data-connected={!!activeSession} />
                <span className="cp-header-text-top">{activeSession ? `${activeSession.username}@${activeSession.host}` : "Remote (None)"}</span>
              </div>
              {activeSession && <PathBar type="remote" currentPath={remotePath} onNavigate={handleNavigate} />}
            </div>
            <div
              className={`sidebar-body drop-zone ${dragOver === "top" ? "drag-over" : ""}`}
              data-drop-zone="top"
              onDragOver={e => handleDragOverZone("top", e)}
              onDragLeave={handleDragLeaveZone}
              onDrop={e => handleDrop("top", e)}
            >
              {activeSession ? (
                <FileBrowser type="remote" sessionId={activeSession.id} currentPath={remotePath} refreshKey={refreshKey} onNavigate={handleNavigate} onOpenFile={openEditor} onDownload={handleContextDownload} onDelete={(f) => handleContextDelete(f, "remote")} onCopy={handleRemoteCopy} onPaste={handleRemotePaste} clipboardFile={remoteClipboard} onBatchDownload={handleBatchDownload} onBatchDelete={(files) => handleBatchDeleteRemote(files, activeSession.id)} crossTargetName={bottomConn.type === "remote" ? (() => { const s = sessions.get(bottomConn.sessionId); return s ? `${s.username}@${s.host}` : ""; })() : undefined} onTransferToRemote={handleTopCrossTransfer} onBatchTransferToRemote={handleTopCrossTransferBatch} onRename={(f) => handleRemoteRename(f)} onNewFolder={handleRemoteNewFolder} showFileMeta={settings.showFileMeta} showFilePermissions={settings.showFilePermissions} showFileOwner={settings.showFileOwner} showFileModified={settings.showFileModified} showFileSize={settings.showFileSize} fileColumnWidths={settings.fileColumnWidths} onColumnWidthsChange={handleColumnWidthsChange} />
              ) : (
                <div className="fb-empty">Click header to connect</div>
              )}
            </div>
          </div>

          <ResizeHandle direction="horizontal" onResize={handleRemoteResize} />

          {/* ── Bottom panel (independent connection) ── */}
          <div className="sidebar-section" style={{ flex: 1 }}>
            <div className="sidebar-section-header cp-header" onClick={e => { if (!(e.target as HTMLElement).closest(".path-bar")) setPickerPanel("bottom"); }}>
              <div className="cp-header-row1" title={bottomConn.type === "remote"
                ? (() => { const s = sessions.get(bottomConn.sessionId); return s ? `${s.username}@${s.host} — click to change connection` : "Click to change connection"; })()
                : "Local Files — click to change connection"}>
                <span className="cp-header-dot cp-dot-bottom" data-connected={bottomConn.type === "remote"} />
                <span className="cp-header-text-bottom">
                  {bottomConn.type === "remote"
                    ? (() => { const s = sessions.get(bottomConn.sessionId); return s ? `${s.username}@${s.host}` : "Remote (None)"; })()
                    : "Local Files"}
                </span>
              </div>
              <PathBar
                type={bottomConn.type === "remote" ? "remote" : "local"}
                currentPath={bottomConn.type === "remote" ? bottomRemotePath : localDir}
                onNavigate={handleBottomNavigate}
              />
            </div>
            <div
              className={`sidebar-body drop-zone ${dragOver === "bottom" ? "drag-over" : ""}`}
              data-drop-zone="bottom"
              onDragOver={e => handleDragOverZone("bottom", e)}
              onDragLeave={handleDragLeaveZone}
              onDrop={e => handleDrop("bottom", e)}
            >
              {bottomConn.type === "remote" ? (
                <FileBrowser type="remote" sessionId={bottomConn.sessionId} currentPath={bottomRemotePath} refreshKey={refreshKey} onNavigate={handleBottomNavigate} onOpenFile={openEditor} onDownload={handleBottomContextDownload} onDelete={(f) => {
                  invoke("sftp_delete", { id: bottomConn.sessionId, path: f.path }).then(() => setRefreshKey(k => k + 1)).catch(e => showToast(String(e)));
                }} onBatchDownload={handleBottomBatchDownload} onBatchDelete={async (files) => {
                  for (const f of files) {
                    try { await invoke("sftp_delete", { id: bottomConn.sessionId, path: f.path }); } catch (e) { showToast(String(e)); return; }
                  }
                  setRefreshKey(k => k + 1);
                }} crossTargetName={activeSession ? `${activeSession.username}@${activeSession.host}` : undefined} onTransferToRemote={handleBottomCrossTransfer} onBatchTransferToRemote={handleBottomCrossTransferBatch} onRename={(f) => handleBottomRemoteRename(f)} onNewFolder={handleBottomRemoteNewFolder} showFileMeta={settings.showFileMeta} showFilePermissions={settings.showFilePermissions} showFileOwner={settings.showFileOwner} showFileModified={settings.showFileModified} showFileSize={settings.showFileSize} fileColumnWidths={settings.fileColumnWidths} onColumnWidthsChange={handleColumnWidthsChange} />
              ) : (
                <FileBrowser type="local" sessionId="" currentPath={localDir} refreshKey={refreshKey} onNavigate={handleBottomNavigate} onUpload={handleContextUpload} onDelete={(f) => handleContextDelete(f, "local")} onBatchUpload={handleBatchUpload} onBatchDelete={handleBatchDeleteLocal} onRename={(f) => handleLocalRename(f)} onNewFolder={handleLocalNewFolder} showFileMeta={settings.showFileMeta} showFilePermissions={settings.showFilePermissions} showFileOwner={settings.showFileOwner} showFileModified={settings.showFileModified} showFileSize={settings.showFileSize} fileColumnWidths={settings.fileColumnWidths} onColumnWidthsChange={handleColumnWidthsChange} />
              )}
            </div>
          </div>
        </div>

        <ResizeHandle direction="vertical" onResize={handleSidebarResize} />

        <div className="main-area">
          {(activeSession || visibleSessions.length > 0) && (
            <div className="term-workspace-wrap">
              <div className="recording-bar">
                <div className="seg term-layout-switcher" role="group" aria-label="Terminal layout">
                  <button className={`seg-btn${terminalLayout === "single" ? " active" : ""}`} onClick={() => setTerminalLayout("single")} title="Single" aria-label="Single"><Square size={11} /></button>
                  <button className={`seg-btn${terminalLayout === "vertical" ? " active" : ""}`} onClick={() => setTerminalLayout("vertical")} title="Vertical split" aria-label="Vertical"><Columns2 size={11} /></button>
                  <button className={`seg-btn${terminalLayout === "horizontal" ? " active" : ""}`} onClick={() => setTerminalLayout("horizontal")} title="Horizontal split" aria-label="Horizontal"><Rows2 size={11} /></button>
                  <button className={`seg-btn${terminalLayout === "grid" ? " active" : ""}`} onClick={() => setTerminalLayout("grid")} title="Grid" aria-label="Grid"><LayoutGrid size={11} /></button>
                </div>
                {recording ? (
                  <>
                    <span className="rec-dot" />
                    <span className="rec-label">REC</span>
                    <span className="rec-time">{Math.max(0, Math.floor((Math.max(recordingTick, recording.startedAt) - recording.startedAt) / 1000))}s</span>
                    <button className="btn btn-sm btn-danger rec-btn-start" onClick={stopRecording} title="Stop recording"><Square size={12} /> Stop</button>
                  </>
                ) : (
                  <>
                    <button className="btn btn-sm" onClick={startRecording} title="Start recording terminal session"><CircleDot size={13} /> Record</button>
                    <button className="btn btn-sm" onClick={() => setShowRecap(true)} title="View recordings"><History size={13} /> Recap</button>
                  </>
                )}
              </div>
              <div className={`term-workspace ${terminalLayout}`}>
                {visibleSessions.map(s => renderTerminalPane(s))}
              </div>
            </div>
          )}
          {editor && (
            <div className="editor-overlay">
              <FileEditor key={`${editor.sessionId}:${editor.path}`} sessionId={editor.sessionId} path={editor.path} fileName={editor.name} onClose={() => { editorDirtyRef.current = false; setEditor(null); }} onDirtyChange={setEditorDirty} onSaved={() => setRefreshKey(k => k + 1)} />
            </div>
          )}
          {!editor && !(activeSession || visibleSessions.length > 0) && (
            <div className="welcome">
              <div className="welcome-brand">
                <img src="/weterm-blink.gif" alt="" className="welcome-logo" />
                <h1>Weterm</h1>
              </div>
              <p>Secure shell, files, and notes in one workspace.</p>
              <button className="btn welcome-connect" onClick={() => setPickerPanel("top")}>New connection</button>
              {history.length > 0 ? (
                <div className="welcome-history">
                  <div className="welcome-history-title">Recent Connections</div>
                  {history.slice(0, 6).map((conn, i) => (
                    <div
                      key={i}
                      className="welcome-history-item"
                      role="button" tabIndex={0}
                      onKeyDown={e => { if (e.key === "Enter") void handlePickerReconnect(conn); }}
                      onDoubleClick={() => handlePickerReconnect(conn)}
                      title={`Double-click to connect to ${conn.username}@${conn.host}`}
                    >
                      <span className="wh-cover" aria-hidden="true">{(conn.name || conn.host || "?").trim().slice(0, 1).toUpperCase()}</span>
                      <span><b>{conn.name}</b><small className="wh-addr"><span className="wh-host">{conn.username}@{conn.host}</span><span className="wh-port">:{conn.port}</span></small></span>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="welcome-hint">Connect with a password, private key, or SSH agent.</p>
              )}
            </div>
          )}
        </div>

        {activityLogWidth > 0 && (settings.showCommandsTab || settings.showTasksTab || settings.showNotepadTab) && (
          <ResizeHandle direction="vertical" onResize={handleActivityLogResize} />
        )}

        {(settings.showCommandsTab || settings.showTasksTab || settings.showNotepadTab) ? (
          <div className="right-panels" ref={rightPanelRef} style={{ width: activityLogWidth || 260 }}>
            {/* ── 1. Commands Panel (top) ── */}
            {settings.showCommandsTab && (
              <div style={commandLogHeight !== null ? { flex: `0 0 ${commandLogHeight}px`, display: "flex", flexDirection: "column", overflow: "hidden", minHeight: 0 } : { flex: 1, display: "flex", flexDirection: "column", overflow: "hidden", minHeight: 0 }}>
                <ActivityLog
                  key={activeId ?? "local"}
                  entries={activityEntries}
                  width={activityLogWidth || 260}
                  maxDisplay={settings.maxDisplayEntries}
                  onDoubleClickEntry={handleActivityDoubleClick}
                  customCommands={customCommands}
                  onAddCustomCommand={handleAddCustomCommand}
                  onDeleteCustomCommand={handleDeleteCustomCommand}
                  onDoubleClickCustomCommand={handleDoubleClickCustomCommand}
                />
              </div>
            )}

            {settings.showCommandsTab && settings.showTasksTab && (
              <ResizeHandle direction="horizontal" onResize={handleCommandLogResize} />
            )}

            {/* ── 2. Tasks Panel (middle) — with history toggle ── */}
            {settings.showTasksTab && (
              <div style={{ flex: 1, display: "flex", flexDirection: "column", overflow: "hidden", minHeight: 0 }}>
                <TaskPanel
                  transfers={sessionTransfers}
                  transferHistory={activeTransferHistory}
                  onCancel={cancelTransfer}
                  onDoubleClick={handleActivityDoubleClick}
                  width={activityLogWidth || 260}
                  maxDisplay={settings.maxDisplayEntries}
                />
              </div>
            )}

            {settings.showTasksTab && settings.showNotepadTab && (
              <ResizeHandle direction="horizontal" onResize={handleNotepadResize} />
            )}

            {/* ── 3. Notepad (bottom) ── */}
            {settings.showNotepadTab && (
              <Notepad savePath={settings.notepadSavePath} height={notepadHeight ?? undefined} fontFamily={settings.notepadFontFamily} fontSize={settings.notepadFontSize} />
            )}
          </div>
        ) : null}
      </div>
      <BottomBar
        statusInfo={statusInfo}
        transfers={transfers}
        isConnected={!!activeSession}
        showCpu={settings.showCpu}
        showMem={settings.showMem}
        showLoginTime={settings.showLoginTime}
        showDuration={settings.showDuration}
        statusStyle={settings.statusStyle}
      />
      <ToastHost />
      {dragGhost && (
        <div className={`drag-ghost${dragGhost.overFolder ? " over-folder" : ""}`} aria-hidden="true" style={{ transform: `translate3d(${dragGhost.x}px, ${dragGhost.y}px, 0)` }}>
          <FileItemIcon isDirectory={dragGhost.isDirectory} isLink={dragGhost.isLink} />
          <span className="drag-ghost-label">{dragGhost.label}</span>
          {dragGhost.count > 1 && <span className="drag-ghost-count">{dragGhost.count}</span>}
        </div>
      )}
      <SettingsModal
        show={showSettings}
        settings={settings}
        onUpdate={handleSaveSettings}
        onClose={() => setShowSettings(false)}
        onResetDefaults={handleResetDefaults}
      />
      <ConfirmReplaceModal
        show={!!conflict}
        fileName={lastConflict?.fileName ?? ""}
        copyName={lastConflict?.copyName ?? ""}
        onReplace={lastConflict?.onReplace ?? (() => {})}
        onRename={lastConflict?.onRename ?? (() => {})}
        onCancel={lastConflict?.onCancel ?? (() => {})}
      />
      <ConnectionPickerModal
        show={!!pickerPanel}
        title={lastPickerPanel === "top" ? "Top Panel - Connect" : "Bottom Panel - Connect"}
        history={history}
        onConnect={handlePickerConnect}
        onReconnect={handlePickerReconnect}
        onUpdateConnection={handleUpdateConnection}
        onDeleteConnection={handleDeleteConnection}
        onReorder={handleReorderHistory}
        onLocal={handlePickerLocal}
        onClose={() => setPickerPanel(null)}
        allowLocal={lastPickerPanel !== "top"}
      />
      <NamePromptModal
        show={!!namePrompt}
        title={lastNamePrompt?.title ?? ""}
        label={lastNamePrompt?.label ?? ""}
        initialValue={lastNamePrompt?.initialValue ?? ""}
        validate={lastNamePrompt?.validate}
        onSubmit={lastNamePrompt?.onSubmit ?? (async () => {})}
        onClose={() => setNamePrompt(null)}
      />
      <Modal show={!!pendingPaste} onClose={cancelPaste} maxWidth={420}>
        <div className="settings-header">
          <h3>Paste multi-line text?</h3>
        </div>
        <div className="paste-preview">
          <span className="paste-preview-count">
            {pendingPaste ? pendingPaste.text.split(/\r?\n/).length : 0} lines
          </span>
          <pre>{pendingPaste?.text.slice(0, 600)}{(pendingPaste?.text.length ?? 0) > 600 ? "\n…" : ""}</pre>
        </div>
        <div className="cp-form-actions" style={{ justifyContent: "flex-end" }}>
          <button className="btn btn-sm btn-ghost" onClick={cancelPaste}>Cancel</button>
          <button className="btn btn-sm" onClick={confirmPaste}>Paste</button>
        </div>
      </Modal>
      <Modal
        show={!!hostKeyPrompt}
        onClose={closeHostKeyPrompt}
        maxWidth={520}
        className="host-key-modal"
        aria-label="Verify SSH host key"
      >
        <div className="settings-header">
          <h3>Verify Server Identity</h3>
        </div>
        <p className="host-key-intro">
          This server key is not trusted yet. Compare the fingerprint with the server administrator or another trusted channel before continuing.
        </p>
        <dl className="host-key-details">
          <div><dt>Server</dt><dd>{hostKeyPrompt?.host}:{hostKeyPrompt?.port}</dd></div>
          <div><dt>Key type</dt><dd>{hostKeyPrompt?.keyType}</dd></div>
          <div><dt>SHA-256 fingerprint</dt><dd><code>{hostKeyPrompt?.fingerprint}</code></dd></div>
        </dl>
        <p className="host-key-warning">The password or private key will not be sent until you trust this exact key. If you are unsure, choose “Not Now”.</p>
        <div className="host-key-actions">
          <button className="btn btn-sm btn-ghost" onClick={closeHostKeyPrompt}>Not Now</button>
          <button className="btn btn-sm" onClick={() => answerHostKeyPrompt(true)}>Trust and Connect</button>
        </div>
      </Modal>
      <Suspense fallback={null}>
        <RecapPanel show={showRecap} onClose={() => setShowRecap(false)} />
      </Suspense>
    </div>
  );
}
