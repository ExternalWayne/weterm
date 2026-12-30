import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ask } from "@tauri-apps/plugin-dialog";
import {
  ArrowUp, Cloud, Download, FilePlus, FileText, FolderOpen, HardDrive, MoreHorizontal,
  Pencil, Plus, RefreshCw, Trash2, Upload,
} from "lucide-react";
import type { FileEntry } from "../types";
import { createId, hasParentRow, uniqueFileName, validateFileName, validateLocalFileName } from "../logic";
import { joinLocalPath, pathBaseName } from "../platform";
import { showToast } from "../toastStore";
import FileItemIcon from "../components/FileItemIcon";
import FileEditor from "../components/FileEditor";
import { ActionSheet, PromptDialog, type ActionItem } from "./MobileDialogs";
import { openMobileFilePicker, pickMobileUploadFolder } from "./mobileFilePicker";
import type { MobileTransfer } from "./types";

interface Props {
  sessionId?: string;
  homePath?: string;
  onRemoteNavigate?: (path: string) => void;
  downloadRevision?: number;
  startTransfer?: (
    item: Omit<MobileTransfer, "status" | "written" | "total" | "speed" | "eta">,
    task: () => Promise<unknown>,
  ) => Promise<unknown>;
  initialMode?: BrowserMode;
  localOnly?: boolean;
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

export default function MobileFiles({
  sessionId,
  homePath,
  onRemoteNavigate,
  downloadRevision,
  startTransfer,
  initialMode = "remote",
  localOnly = false,
}: Props) {
  const [mode, setMode] = useState<BrowserMode>(localOnly ? "local" : initialMode);
  const [remotePath, setRemotePath] = useState(homePath || "/");
  const [localRoot, setLocalRoot] = useState<string | null>(null);
  const [rootError, setRootError] = useState("");
  const [rootRetry, setRootRetry] = useState(0);
  const [localPath, setLocalPath] = useState<string | null>(null);
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);
  const [sheet, setSheet] = useState<SheetState | null>(null);
  const [prompt, setPrompt] = useState<PromptState | null>(null);
  const [editor, setEditor] = useState<{ path: string; name: string } | null>(null);
  const [importing, setImporting] = useState(false);
  const [preparingUpload, setPreparingUpload] = useState(false);
  const [uploadMenuOpen, setUploadMenuOpen] = useState(false);

  useEffect(() => {
    let disposed = false;
    setRootError("");
    invoke<string>("get_default_local_dir")
      .then(dir => {
        if (disposed) return;
        setLocalRoot(dir);
        setLocalPath(dir);
      })
      .catch(e => {
        if (!disposed) setRootError(`Cannot open local files: ${e}`);
      });
    return () => { disposed = true; };
  }, [rootRetry]);

  const currentPath = mode === "remote" ? remotePath : (localPath ?? "");

  const displayPath = (() => {
    if (!localOnly || !currentPath) return currentPath;
    if (!localRoot) return "Downloads";
    if (currentPath === localRoot) return "Downloads";
    const prefix = localRoot.endsWith("/") ? localRoot : `${localRoot}/`;
    return currentPath.startsWith(prefix)
      ? `Downloads/${currentPath.slice(prefix.length)}`
      : "Downloads";
  })();

  const localRevision = mode === "local" ? downloadRevision : undefined;
  useEffect(() => {
    if (!currentPath || (mode === "remote" && !sessionId)) {
      setEntries([]);
      setLoading(!rootError);
      setError(rootError);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError("");
    const run = async () => {
      try {
        const result = mode === "remote" && sessionId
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
  }, [mode, currentPath, refreshTick, sessionId, localRevision, rootError]);

  const refresh = () => setRefreshTick(t => t + 1);

  const navigate = (path: string) => {
    if (mode === "remote") {
      setRemotePath(path);
      onRemoteNavigate?.(path);
    } else setLocalPath(path);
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
    if (!sessionId || !startTransfer) { showToast("Remote session is not available"); return; }
    const activeSessionId = sessionId;
    const activeStartTransfer = startTransfer;
    const existing = await invoke<FileEntry[]>("local_list_files", { path: localRoot })
      .catch(e => { showToast(`Cannot check Downloads: ${e}`); return null; });
    if (!existing) return;
    const names = new Set(existing.map(f => f.name));
    const safeName = uniqueFileName(entry.name, names, entry.is_dir);
    const dst = joinLocalPath(localRoot, safeName);
    const tid = createId();
    const item = {
      id: tid,
      name: `${entry.path} → ${dst}`,
      direction: "download" as const,
      sessionId: activeSessionId,
      written: 0, total: 0, speed: 0, eta: 0,
    };
    void activeStartTransfer(item, () =>
      entry.is_dir
        ? invoke("sftp_download_dir", { id: activeSessionId, remotePath: entry.path, localPath: dst, transferId: tid })
        : invoke("sftp_download", { id: activeSessionId, remotePath: entry.path, localPath: dst, transferId: tid }),
    );
  };

  const uploadPicked = async () => {
    if (mode !== "remote" || !currentPath || !sessionId || !startTransfer) return;
    const activeSessionId = sessionId;
    const activeStartTransfer = startTransfer;
    setPreparingUpload(true);
    try {
      const picked = await openMobileFilePicker("Upload from Files", true);
      if (picked.length === 0) return;
      const existing = await invoke<FileEntry[]>("sftp_list_files", { id: activeSessionId, path: currentPath });
      const names = new Set(existing.map(f => f.name));
      for (const localPathPicked of picked) {
        const base = pathBaseName(localPathPicked) || localPathPicked;
        const safeName = uniqueFileName(base, names);
        const dst = joinRemote(currentPath, safeName);
        const tid = createId();
        const item = {
          id: tid,
          name: `${base} → ${dst}`,
          direction: "upload" as const,
          sessionId: activeSessionId,
          written: 0, total: 0, speed: 0, eta: 0,
        };
        void activeStartTransfer(item, () =>
          invoke("sftp_upload", { id: activeSessionId, localPath: localPathPicked, remotePath: dst, transferId: tid }),
        ).then(refresh);
      }
    } catch (e) {
      showToast(`Cannot upload: ${e}`);
    } finally {
      setPreparingUpload(false);
    }
  };

  const uploadFolderPicked = async () => {
    if (mode !== "remote" || !currentPath || !sessionId || !startTransfer) return;
    const activeSessionId = sessionId;
    const activeStartTransfer = startTransfer;
    const remoteDir = currentPath;
    setPreparingUpload(true);
    let stagedFolder: string | null = null;
    try {
      stagedFolder = await pickMobileUploadFolder();
      if (!stagedFolder) return;
      const folderName = pathBaseName(stagedFolder) || "Upload";
      const existing = await invoke<FileEntry[]>("sftp_list_files", { id: activeSessionId, path: remoteDir });
      const names = new Set(existing.map(f => f.name));
      const safeName = uniqueFileName(folderName, names, true);
      const dst = joinRemote(remoteDir, safeName);
      const tid = createId();
      const item = {
        id: tid,
        name: `${folderName} → ${dst}`,
        direction: "upload" as const,
        sessionId: activeSessionId,
        written: 0, total: 0, speed: 0, eta: 0,
      };
      await activeStartTransfer(item, () =>
        invoke("sftp_upload_dir", {
          id: activeSessionId,
          localPath: stagedFolder,
          remotePath: dst,
          transferId: tid,
          exclusiveRoot: true,
        }),
      ).then(refresh);
    } catch (e) {
      if (stagedFolder) {
        await invoke("discard_upload_staging", { path: stagedFolder }).catch(() => {});
      }
      showToast(`Cannot upload folder: ${e}`);
    } finally {
      setPreparingUpload(false);
    }
  };

  // Import files from any iOS Files location into the current Weterm folder.
  const importFromFiles = async () => {
    if (importing) return;
    if (!localPath) { showToast("Local storage is not ready yet"); return; }
    const destDir = localPath;
    let picked: string[];
    try {
      picked = await openMobileFilePicker("Import from Files", true);
    } catch (e) {
      showToast(`Cannot import: ${e}`);
      return;
    }
    if (picked.length === 0) return;
    setImporting(true);
    try {
      const existing = await invoke<FileEntry[]>("local_list_files", { path: destDir });
      const names = new Set(existing.map(f => f.name));
      let imported = 0;
      let failed = 0;
      for (const source of picked) {
        const base = pathBaseName(source);
        if (!base) { failed += 1; continue; }
        const safeName = uniqueFileName(base, names);
        const dest = joinLocalPath(destDir, safeName);
        try {
          await invoke("local_import_file", { sourcePath: source, destPath: dest });
          imported += 1;
        } catch {
          names.delete(safeName);
          failed += 1;
        }
      }
      if (imported > 0) refresh();
      if (failed > 0) {
        showToast(imported > 0
          ? `Imported ${imported} file${imported === 1 ? "" : "s"}, ${failed} failed`
          : `Cannot import: ${failed} file${failed === 1 ? "" : "s"} failed`);
      } else if (imported > 0) {
        showToast(`Imported ${imported} file${imported === 1 ? "" : "s"}`);
      }
    } catch (e) {
      showToast(`Cannot import: ${e}`);
    } finally {
      setImporting(false);
    }
  };

  const uploadLocalEntry = async (entry: FileEntry) => {
    if (!sessionId || !startTransfer) { showToast("Remote session is not available"); return; }
    const activeSessionId = sessionId;
    const activeStartTransfer = startTransfer;
    const remoteDir = remotePath;
    try {
      const existing = await invoke<FileEntry[]>("sftp_list_files", { id: activeSessionId, path: remoteDir });
      const names = new Set(existing.map(f => f.name));
      const safeName = uniqueFileName(entry.name, names, entry.is_dir);
      const dst = joinRemote(remoteDir, safeName);
      const tid = createId();
      const item = {
        id: tid,
        name: `${entry.name} → ${dst}`,
        direction: "upload" as const,
        sessionId: activeSessionId,
        written: 0, total: 0, speed: 0, eta: 0,
      };
      void activeStartTransfer(item, () =>
        entry.is_dir
          ? invoke("sftp_upload_dir", {
              id: activeSessionId,
              localPath: entry.path,
              remotePath: dst,
              transferId: tid,
              exclusiveRoot: true,
            })
          : invoke("sftp_upload", { id: activeSessionId, localPath: entry.path, remotePath: dst, transferId: tid }),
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
      if (entryMode === "remote" && sessionId) await invoke("sftp_delete", { id: sessionId, path: entry.path });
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
      if (!localOnly && sessionId && startTransfer) {
        actions.push({
          label: "Upload to current remote folder",
          icon: <Upload size={19} />,
          onSelect: () => { void uploadLocalEntry(entry); },
        });
      }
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
  }, [sheet, remotePath, entries, localRoot, localOnly, sessionId, startTransfer]); // eslint-disable-line react-hooks/exhaustive-deps

  const submitPrompt = async (value: string) => {
    if (!prompt) return;
    if (prompt.kind === "mkdir") {
      if (prompt.mode === "remote" && sessionId) {
        await invoke("sftp_create_dir", { id: sessionId, path: joinRemote(remotePath, value) });
      } else if (prompt.mode === "local" && localPath) {
        await invoke("local_create_dir", { path: joinLocalPath(localPath, value) });
      }
    } else if (prompt.entry) {
      const newPath = replaceBaseName(prompt.entry.path, value);
      if (prompt.mode === "remote" && sessionId) {
        await invoke("sftp_rename", { id: sessionId, oldPath: prompt.entry.path, newPath });
      } else if (prompt.mode === "local") {
        await invoke("local_rename", { oldPath: prompt.entry.path, newPath });
      }
    }
    refresh();
  };

  return (
    <div className="m-files">
      <div className="m-files-top">
        {localOnly ? (
          <div className="m-files-spacer" />
        ) : (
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
        )}
        <div className="m-files-tools">
          {mode === "remote" && !localOnly ? (
            <button
              className="m-tool-btn"
              onClick={() => setUploadMenuOpen(true)}
              disabled={preparingUpload}
              aria-label="Upload from Files"
            >
              {preparingUpload ? <span className="m-inline-spinner" /> : <Upload size={19} />}
            </button>
          ) : (
            <button
              className="m-tool-btn"
              onClick={() => void importFromFiles()}
              disabled={importing}
              aria-label="Import from Files"
            >
              {importing ? <span className="m-inline-spinner" /> : <FilePlus size={19} />}
            </button>
          )}
          <button
            className="m-tool-btn"
            disabled={!currentPath}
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
        <span className="m-path-text" title={displayPath}>{displayPath || "…"}</span>
      </div>

      <div className="m-files-scroll">
        {loading ? (
          <div className="m-files-state"><span className="m-spinner m-spinner-dark" /> Loading…</div>
        ) : error ? (
          <div className="m-files-state error">
            <p>{error}</p>
            <button className="m-btn m-btn-ghost m-btn-sm" onClick={mode === "local" && !localRoot
              ? () => setRootRetry(n => n + 1) : refresh}>Retry</button>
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
              mode === "local" ? (
                <div className="m-files-state">
                  <span>This folder is empty.</span>
                  <button
                    className="m-btn m-btn-ghost m-btn-sm"
                    onClick={() => void importFromFiles()}
                    disabled={importing}
                  >
                    {importing ? <span className="m-inline-spinner" /> : <FilePlus size={16} />}
                    {importing ? "Importing…" : "Import from Files"}
                  </button>
                </div>
              ) : (
                <div className="m-files-state">This folder is empty.</div>
              )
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
        subtitle={sheet ? (sheet.entry.is_dir ? "Folder" : sheet.mode === "remote" ? `${fmtSize(sheet.entry.size)} · ${sheet.entry.path}` : fmtSize(sheet.entry.size)) : undefined}
        actions={sheetActions}
        onClose={() => setSheet(null)}
      />

      <ActionSheet
        open={uploadMenuOpen}
        title="Upload to current folder"
        subtitle={remotePath}
        actions={[
          {
            label: "Upload files from Files",
            icon: <Upload size={19} />,
            onSelect: () => { void uploadPicked(); },
          },
          {
            label: "Upload folder from Files",
            icon: <FolderOpen size={19} />,
            onSelect: () => { void uploadFolderPicked(); },
          },
        ]}
        onClose={() => setUploadMenuOpen(false)}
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

      {editor && sessionId && (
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
