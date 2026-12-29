import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ask, open } from "@tauri-apps/plugin-dialog";
import {
  ArrowUp, Cloud, Download, FileText, FolderOpen, HardDrive, MoreHorizontal,
  Pencil, Plus, RefreshCw, Trash2, Upload,
} from "lucide-react";
import type { FileEntry } from "../types";
import { hasParentRow, uniqueFileName, validateFileName, validateLocalFileName } from "../logic";
import { fileUriToPath, joinLocalPath, pathBaseName } from "../platform";
import { showToast } from "../toastStore";
import FileItemIcon from "../components/FileItemIcon";
import FileEditor from "../components/FileEditor";
import { ActionSheet, PromptDialog, type ActionItem } from "./MobileDialogs";
import type { MobileTransfer } from "./types";

interface Props {
  sessionId: string;
  homePath: string;
  startTransfer: (
    item: Omit<MobileTransfer, "status" | "written" | "total" | "speed" | "eta">,
    task: () => Promise<unknown>,
  ) => Promise<unknown>;
}

type BrowserMode = "remote" | "local";

interface SheetState {
  entry: FileEntry;
  mode: BrowserMode;
}

interface PromptState {
  kind: "rename" | "mkdir";
  mode: BrowserMode;
  entry?: FileEntry;
}

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(1)} GB`;
}

/** Parent directory for both POSIX and Windows-style paths. */
function parentOf(path: string): string | null {
  const clean = path.replace(/[\\/]+$/, "") || "/";
  if (clean === "/" || clean === "~" || /^[A-Za-z]:[\\/]?$/.test(clean)) return null;
  const last = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  if (last < 0) return "/";
  if (/^[A-Za-z]:/.test(clean) && last <= 2) return clean.slice(0, 3);
  return last === 0 ? "/" : clean.slice(0, last);
}

function joinRemote(dir: string, name: string): string {
  const sep = dir.includes("\\") && !dir.includes("/") ? "\\" : "/";
  return dir.replace(/[\\/]+$/, "") + sep + name;
}

function replaceBaseName(path: string, newName: string): string {
  const clean = path.replace(/[\\/]+$/, "");
  const last = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  if (last < 0) return newName;
  if (last === 0) return "/" + newName;
  if (/^[A-Za-z]:/.test(clean) && last <= 2) return clean.slice(0, 3) + newName;
  return clean.slice(0, last + 1) + newName;
}

export default function MobileFiles({ sessionId, homePath, startTransfer }: Props) {
  const [mode, setMode] = useState<BrowserMode>("remote");
  const [remotePath, setRemotePath] = useState(homePath || "/");
  const [localRoot, setLocalRoot] = useState<string | null>(null);
  const [localPath, setLocalPath] = useState<string | null>(null);
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);
  const [sheet, setSheet] = useState<SheetState | null>(null);
  const [prompt, setPrompt] = useState<PromptState | null>(null);
  const [editor, setEditor] = useState<{ path: string; name: string } | null>(null);

  useEffect(() => {
    let disposed = false;
    invoke<string>("get_default_local_dir")
      .then(dir => {
        if (disposed) return;
        setLocalRoot(dir);
        setLocalPath(dir);
      })
      .catch(e => {
        if (!disposed) showToast(`Cannot open local files: ${e}`);
      });
    return () => { disposed = true; };
  }, []);

  const currentPath = mode === "remote" ? remotePath : (localPath ?? "");

  useEffect(() => {
    if (!currentPath) { setLoading(false); return; }
    let cancelled = false;
    setLoading(true);
    setError("");
    const run = async () => {
      try {
        const result = mode === "remote"
          ? await invoke<FileEntry[]>("sftp_list_files", { id: sessionId, path: currentPath })
          : await invoke<FileEntry[]>("local_list_files", { path: currentPath });
        if (!cancelled) setEntries(result);
      } catch (e) {
        if (!cancelled) {
          setEntries([]);
          setError(String(e));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void run();
    return () => { cancelled = true; };
  }, [mode, currentPath, refreshTick, sessionId]);

  const refresh = () => setRefreshTick(t => t + 1);

  const navigate = (path: string) => {
    if (mode === "remote") setRemotePath(path);
    else setLocalPath(path);
  };

  const canGoUp = !!currentPath && (mode === "remote"
    ? hasParentRow(currentPath, false)
    : hasParentRow(currentPath, true) && currentPath !== localRoot);

  const goUp = () => {
    if (!currentPath || !canGoUp) return;
    const parent = parentOf(currentPath);
    if (parent) navigate(parent);
  };

  // ── Remote actions ──

  const download = async (entry: FileEntry) => {
    if (!localRoot) { showToast("Local storage is not ready yet"); return; }
    const existing = await invoke<FileEntry[]>("local_list_files", { path: localRoot }).catch(() => [] as FileEntry[]);
    const names = new Set(existing.map(f => f.name));
    const safeName = uniqueFileName(entry.name, names, entry.is_dir);
    const dst = joinLocalPath(localRoot, safeName);
    const tid = crypto.randomUUID();
    const item = {
      id: tid,
      name: `${entry.path} → ${dst}`,
      direction: "download" as const,
      sessionId,
      written: 0, total: 0, speed: 0, eta: 0,
    };
    void startTransfer(item, () =>
      entry.is_dir
        ? invoke("sftp_download_dir", { id: sessionId, remotePath: entry.path, localPath: dst, transferId: tid })
        : invoke("sftp_download", { id: sessionId, remotePath: entry.path, localPath: dst, transferId: tid }),
    );
  };

  const uploadPicked = async () => {
    if (mode !== "remote" || !currentPath) return;
    try {
      const result = await open({ multiple: true, title: "Choose files to upload" });
      const picked = (Array.isArray(result) ? result : result ? [result] : [])
        .filter((item): item is string => typeof item === "string" && item.length > 0)
        .map(fileUriToPath);
      if (picked.length === 0) return;
      const existing = await invoke<FileEntry[]>("sftp_list_files", { id: sessionId, path: currentPath }).catch(() => entries);
      const names = new Set(existing.map(f => f.name));
      for (const localPathPicked of picked) {
        const base = pathBaseName(localPathPicked) || localPathPicked;
        const safeName = uniqueFileName(base, names);
        names.add(safeName);
        const dst = joinRemote(currentPath, safeName);
        const tid = crypto.randomUUID();
        const item = {
          id: tid,
          name: `${localPathPicked} → ${dst}`,
          direction: "upload" as const,
          sessionId,
          written: 0, total: 0, speed: 0, eta: 0,
        };
        void startTransfer(item, () =>
          invoke("sftp_upload", { id: sessionId, localPath: localPathPicked, remotePath: dst, transferId: tid }),
        ).then(refresh);
      }
    } catch (e) {
      showToast(`Cannot upload: ${e}`);
    }
  };

  const uploadLocalEntry = async (entry: FileEntry) => {
    const remoteDir = remotePath;
    try {
      const existing = await invoke<FileEntry[]>("sftp_list_files", { id: sessionId, path: remoteDir });
      const names = new Set(existing.map(f => f.name));
      const safeName = uniqueFileName(entry.name, names, entry.is_dir);
      const dst = joinRemote(remoteDir, safeName);
      const tid = crypto.randomUUID();
      const item = {
        id: tid,
        name: `${entry.path} → ${dst}`,
        direction: "upload" as const,
        sessionId,
        written: 0, total: 0, speed: 0, eta: 0,
      };
      void startTransfer(item, () =>
        entry.is_dir
          ? invoke("sftp_upload_dir", { id: sessionId, localPath: entry.path, remotePath: dst, transferId: tid })
          : invoke("sftp_upload", { id: sessionId, localPath: entry.path, remotePath: dst, transferId: tid }),
      ).then(refresh);
    } catch (e) {
      showToast(`Cannot upload: ${e}`);
    }
  };

  const removeEntry = async (entry: FileEntry, entryMode: BrowserMode) => {
    const ok = await ask(`Delete “${entry.name}”? This cannot be undone.`, {
      title: "Delete",
      kind: "warning",
      okLabel: "Delete",
      cancelLabel: "Cancel",
    }).catch(() => false);
    if (!ok) return;
    try {
      if (entryMode === "remote") await invoke("sftp_delete", { id: sessionId, path: entry.path });
      else await invoke("local_delete", { path: entry.path });
      refresh();
    } catch (e) {
      showToast(`Delete failed: ${e}`);
    }
  };

  const sheetActions = useMemo<ActionItem[]>(() => {
    if (!sheet) return [];
    const { entry, mode: entryMode } = sheet;
    const actions: ActionItem[] = [];
    if (entryMode === "remote") {
      if (entry.is_dir) {
        actions.push({
          label: "Open folder",
          icon: <FolderOpen size={19} />,
          onSelect: () => navigate(entry.path),
        });
      } else {
        actions.push({
          label: "Open in editor",
          icon: <FileText size={19} />,
          onSelect: () => setEditor({ path: entry.path, name: entry.name }),
        });
      }
      actions.push({
        label: "Download to Files",
        icon: <Download size={19} />,
        onSelect: () => { void download(entry); },
      });
    } else {
      if (entry.is_dir) {
        actions.push({
          label: "Open folder",
          icon: <FolderOpen size={19} />,
          onSelect: () => navigate(entry.path),
        });
      }
      actions.push({
        label: "Upload to current remote folder",
        icon: <Upload size={19} />,
        onSelect: () => { void uploadLocalEntry(entry); },
      });
    }
    actions.push({
      label: "Rename",
      icon: <Pencil size={19} />,
      onSelect: () => setPrompt({ kind: "rename", mode: entryMode, entry }),
    });
    actions.push({
      label: "Delete",
      icon: <Trash2 size={19} />,
      danger: true,
      onSelect: () => { void removeEntry(entry, entryMode); },
    });
    return actions;
  }, [sheet, remotePath, entries, localRoot]); // eslint-disable-line react-hooks/exhaustive-deps

  const submitPrompt = async (value: string) => {
    if (!prompt) return;
    if (prompt.kind === "mkdir") {
      if (prompt.mode === "remote") {
        await invoke("sftp_create_dir", { id: sessionId, path: joinRemote(remotePath, value) });
      } else if (localPath) {
        await invoke("local_create_dir", { path: joinLocalPath(localPath, value) });
      }
    } else if (prompt.entry) {
      const newPath = replaceBaseName(prompt.entry.path, value);
      if (prompt.mode === "remote") {
        await invoke("sftp_rename", { id: sessionId, oldPath: prompt.entry.path, newPath });
      } else {
        await invoke("local_rename", { oldPath: prompt.entry.path, newPath });
      }
    }
    refresh();
  };

  return (
    <div className="m-files">
      <div className="m-files-top">
        <div className="m-seg m-files-seg">
          <button
            className={`m-seg-btn${mode === "remote" ? " active" : ""}`}
            onClick={() => setMode("remote")}
          ><Cloud size={15} /> Remote</button>
          <button
            className={`m-seg-btn${mode === "local" ? " active" : ""}`}
            onClick={() => setMode("local")}
          ><HardDrive size={15} /> On My iPhone</button>
        </div>
        <div className="m-files-tools">
          {mode === "remote" && (
            <button className="m-tool-btn" onClick={() => void uploadPicked()} aria-label="Upload files">
              <Upload size={19} />
            </button>
          )}
          <button
            className="m-tool-btn"
            onClick={() => setPrompt({ kind: "mkdir", mode })}
            aria-label="New folder"
          >
            <Plus size={20} />
          </button>
          <button className="m-tool-btn" onClick={refresh} aria-label="Refresh">
            <RefreshCw size={18} />
          </button>
        </div>
      </div>

      <div className="m-path-bar">
        <button className="m-path-up" onClick={goUp} disabled={!canGoUp} aria-label="Parent folder">
          <ArrowUp size={18} />
        </button>
        <span className="m-path-text" title={currentPath}>{currentPath || "…"}</span>
      </div>

      <div className="m-files-scroll">
        {loading ? (
          <div className="m-files-state"><span className="m-spinner m-spinner-dark" /> Loading…</div>
        ) : error ? (
          <div className="m-files-state error">
            <p>{error}</p>
            <button className="m-btn m-btn-ghost m-btn-sm" onClick={refresh}>Retry</button>
          </div>
        ) : (
          <>
            {canGoUp && (
              <button className="m-file-row parent" onClick={goUp}>
                <span className="m-file-icon"><FolderOpen size={20} /></span>
                <span className="m-file-name">..</span>
              </button>
            )}
            {entries.length === 0 && (
              <div className="m-files-state">This folder is empty.</div>
            )}
            {entries.map(entry => (
              <div key={entry.path} className="m-file-row-wrap">
                <button
                  className="m-file-row"
                  onClick={() => {
                    if (entry.is_dir) navigate(entry.path);
                    else if (mode === "remote") setEditor({ path: entry.path, name: entry.name });
                    else setSheet({ entry, mode });
                  }}
                  onContextMenu={e => { e.preventDefault(); setSheet({ entry, mode }); }}
                >
                  <span className="m-file-icon"><FileItemIcon isDirectory={entry.is_dir} /></span>
                  <span className="m-file-main">
                    <span className="m-file-name">{entry.name}</span>
                    <span className="m-file-meta">
                      {entry.is_dir ? "Folder" : fmtSize(entry.size)}
                      {entry.modified && entry.modified !== "--" ? ` · ${entry.modified}` : ""}
                    </span>
                  </span>
                </button>
                <button
                  className="m-file-more"
                  aria-label={`Actions for ${entry.name}`}
                  onClick={() => setSheet({ entry, mode })}
                >
                  <MoreHorizontal size={20} />
                </button>
              </div>
            ))}
          </>
        )}
      </div>

      <ActionSheet
        open={!!sheet}
        title={sheet?.entry.name}
        subtitle={sheet ? (sheet.entry.is_dir ? "Folder" : `${fmtSize(sheet.entry.size)} · ${sheet.entry.path}`) : undefined}
        actions={sheetActions}
        onClose={() => setSheet(null)}
      />

      <PromptDialog
        open={!!prompt}
        title={prompt?.kind === "rename" ? "Rename" : "New folder"}
        label={prompt?.kind === "rename" ? "New name" : "Folder name"}
        initialValue={prompt?.kind === "rename" ? (prompt.entry?.name ?? "") : ""}
        confirmText={prompt?.kind === "rename" ? "Rename" : "Create"}
        validate={prompt?.mode === "local" ? validateLocalFileName : validateFileName}
        onSubmit={submitPrompt}
        onClose={() => setPrompt(null)}
      />

      {editor && (
        <div className="m-editor-overlay">
          <FileEditor
            key={`${sessionId}:${editor.path}`}
            sessionId={sessionId}
            path={editor.path}
            fileName={editor.name}
            onClose={() => setEditor(null)}
            onSaved={() => refresh()}
          />
        </div>
      )}
    </div>
  );
}
