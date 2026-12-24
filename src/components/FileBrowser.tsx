import { useState, useEffect, useCallback, useRef, memo, useMemo } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import { showToast } from "../toastStore";
import { sortFileEntries, topLevelSelection, hasParentRow } from "../logic";
import type { FileSortKey, FileSortState } from "../logic";
import { invoke } from "@tauri-apps/api/core";
import {
  ArrowRightLeft, Check, ChevronRight, ClipboardCopy, Download,
  FolderPlus, Search, ArrowUp, List, ListTree, Minus, Pencil, RefreshCw, Trash2, Upload,
} from "lucide-react";
import type { FileEntry, FileColumnWidths } from "../types";
import { clampMenuPoint, SpringSurface, useLast } from "../ui/spring";
import FileItemIcon from "./FileItemIcon";
import SFSymbol from "./SFSymbol";

// Cached size display string — avoid allocating on every render
function sz(s: number): string {
  if (s < 1024) return `${s}B`;
  if (s < 1048576) return `${(s/1024).toFixed(0)}KB`;
  if (s < 1073741824) return `${(s/1048576).toFixed(1)}MB`;
  return `${(s/1073741824).toFixed(1)}GB`;
}

// Default file-list column widths (px). Modified/Size start narrower so long
// file names get more room; users can drag header handles to adjust (persisted).
const DEFAULT_COLUMN_WIDTHS: FileColumnWidths = { perms: 68, owner: 48, modified: 60, size: 36 };
// Drag clamp: meta columns keep readable content at these bounds.
const MIN_COL_WIDTH = 40;
const MAX_COL_WIDTH = 200;

// Pre-compute display size once per file entry (avoids per-render allocation)
interface FileEntryDisplay extends FileEntry {
  _sizeDisp: string;
}

function addDisplayFields(entry: FileEntry): FileEntryDisplay {
  return { ...entry, _sizeDisp: entry.is_dir ? "" : sz(entry.size) };
}

// ── Memoized FileRow — skips re-render when selection state unchanged ──
interface FileRowProps {
  f: FileEntryDisplay;
  isSelected: boolean;
  showPerms: boolean;
  showOwner: boolean;
  showModified: boolean;
  showSize: boolean;
  onRowClick: (e: React.MouseEvent, path: string) => void;
  onRowDblClick: (path: string) => void;
  onCheckClick: (e: React.MouseEvent, path: string) => void;
  onRowCtxMenu: (e: React.MouseEvent, path: string) => void;
  onRowMouseDown: (e: React.PointerEvent, path: string) => void;
}

const FileRow = memo(function FileRow({
  f, isSelected, showPerms, showOwner, showModified, showSize,
  onRowClick, onRowDblClick, onCheckClick, onRowCtxMenu, onRowMouseDown,
}: FileRowProps) {
  return (
    <div
      className={`fb-row${isSelected ? " selected" : ""}`}
      onClick={e => onRowClick(e, f.path)}
      onPointerDown={e => onRowMouseDown(e, f.path)}
      onDoubleClick={() => onRowDblClick(f.path)}
      title={`${f.is_dir ? "Folder" : "File"}: ${f.path}${f._sizeDisp ? ` — ${f._sizeDisp}` : ""}`}
      onContextMenu={e => onRowCtxMenu(e, f.path)}
      data-row-path={f.is_dir ? f.path : undefined}
    >
      <span className="fb-check-cell" onClick={e => onCheckClick(e, f.path)}>
        <span className={`fb-check${isSelected ? " checked" : ""}`}>
          {isSelected ? <Check size={12} strokeWidth={3} /> : null}
        </span>
      </span>
      <span className="fb-n" title={f.name}>
        <FileItemIcon isDirectory={f.is_dir} isLink={f.permissions.startsWith("l")} />
        <span className="fb-file-label">{f.name}</span>
      </span>
      {showPerms && (
        <span className="fb-p">
          <span className="fb-sep" aria-hidden="true" />
          {f.permissions}
        </span>
      )}
      {showOwner && (
        <span className="fb-o" title={f.owner}>
          <span className="fb-sep" aria-hidden="true" />
          {f.owner}
        </span>
      )}
      {showModified && (
        <span className="fb-m" title={f.modified}>
          <span className="fb-sep" aria-hidden="true" />
          {f.modified}
        </span>
      )}
      {showSize && (
        <span className="fb-s" title={f._sizeDisp || undefined}>
          <span className="fb-sep" aria-hidden="true" />
          {f._sizeDisp}
        </span>
      )}
      <span className="fb-toggle-spacer" aria-hidden="true" />
    </div>
  );
});

interface TreeFileRowProps extends FileRowProps {
  depth: number;
  isExpanded: boolean;
  onToggle: () => void;
}

const TreeFileRow = memo(function TreeFileRow({
  f, isSelected, showPerms, showOwner, showModified, showSize,
  onRowClick, onRowDblClick, onCheckClick, onRowCtxMenu, onRowMouseDown,
  depth, isExpanded, onToggle,
}: TreeFileRowProps) {
  return (
    <div
      className={`fb-row fb-tree-row${isSelected ? " selected" : ""}`}
      onClick={e => onRowClick(e, f.path)}
      onPointerDown={e => onRowMouseDown(e, f.path)}
      onDoubleClick={() => onRowDblClick(f.path)}
      title={`${f.is_dir ? "Folder" : "File"}: ${f.path}${f._sizeDisp ? ` — ${f._sizeDisp}` : ""}`}
      onContextMenu={e => onRowCtxMenu(e, f.path)}
      data-row-path={f.is_dir ? f.path : undefined}
    >
      <span className="fb-check-cell" onClick={e => onCheckClick(e, f.path)}>
        <span className={`fb-check${isSelected ? " checked" : ""}`}>
          {isSelected ? <Check size={12} strokeWidth={3} /> : null}
        </span>
      </span>
      <span className="fb-n fb-tree-name" style={{ paddingLeft: 4 + depth * 14 }}>
        {f.is_dir ? (
          <button
            className={`fb-chevron${isExpanded ? " open" : ""}`}
            onClick={e => { e.stopPropagation(); onToggle(); }}
            title={isExpanded ? "Collapse folder" : "Expand folder"}
            aria-label={isExpanded ? "Collapse" : "Expand"}
            aria-expanded={isExpanded}
          >
            <ChevronRight size={12} />
          </button>
        ) : (
          <span className="fb-chevron-spacer" />
        )}
        <FileItemIcon isDirectory={f.is_dir} expanded={isExpanded} isLink={f.permissions.startsWith("l")} />
        <span className="fb-tree-label">{f.name}</span>
      </span>
      {showPerms && (
        <span className="fb-p">
          <span className="fb-sep" aria-hidden="true" />
          {f.permissions}
        </span>
      )}
      {showOwner && (
        <span className="fb-o" title={f.owner}>
          <span className="fb-sep" aria-hidden="true" />
          {f.owner}
        </span>
      )}
      {showModified && (
        <span className="fb-m" title={f.modified}>
          <span className="fb-sep" aria-hidden="true" />
          {f.modified}
        </span>
      )}
      {showSize && (
        <span className="fb-s" title={f._sizeDisp || undefined}>
          <span className="fb-sep" aria-hidden="true" />
          {f._sizeDisp}
        </span>
      )}
      <span className="fb-toggle-spacer" aria-hidden="true" />
    </div>
  );
});

interface Props {
  type: "remote" | "local";
  sessionId: string;
  currentPath: string;
  refreshKey: number;
  onNavigate: (p: string) => void;
  onOpenFile?: (sid: string, p: string) => void;
  // Single-item actions (handles both files and dirs internally)
  onUpload?: (file: FileEntry) => void;
  onDownload?: (file: FileEntry) => void;
  onDelete?: (file: FileEntry) => void;
  onCopy?: (file: FileEntry) => void;
  onPaste?: () => void;
  clipboardFile?: { path: string; name: string } | null;
  // Batch actions (handles mixed files+dirs internally)
  onBatchDownload?: (files: FileEntry[]) => void;
  onBatchUpload?: (files: FileEntry[]) => void;
  onBatchDelete?: (files: FileEntry[]) => void;
  // Cross-server transfer (this remote → another remote)
  crossTargetName?: string;
  onTransferToRemote?: (file: FileEntry) => void;
  onBatchTransferToRemote?: (files: FileEntry[]) => void;
  // Rename & new folder
  onRename?: (file: FileEntry) => void;
  onNewFolder?: () => void;
  // Display settings
  showFileMeta?: boolean;
  showFilePermissions?: boolean;
  showFileOwner?: boolean;
  showFileModified?: boolean;
  showFileSize?: boolean;
  fileColumnWidths?: FileColumnWidths;
  onColumnWidthsChange?: (w: FileColumnWidths) => void;
}

interface CtxMenu {
  x: number; y: number; file: FileEntry;
}

export default memo(function FileBrowser({ type, sessionId, currentPath, refreshKey, onNavigate, onOpenFile, onUpload, onDownload, onDelete, onCopy, onPaste, clipboardFile, onBatchDownload, onBatchUpload, onBatchDelete, crossTargetName, onTransferToRemote, onBatchTransferToRemote, onRename, onNewFolder, showFilePermissions, showFileOwner, showFileModified, showFileSize, fileColumnWidths, onColumnWidthsChange }: Props) {
  const [files, setFiles] = useState<FileEntryDisplay[]>([]);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  useEffect(() => { setQuery(""); }, [currentPath]);
  const requestRef = useRef(0);
  const [loading, setLoading] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<CtxMenu | null>(null);
  const [emptyMenu, setEmptyMenu] = useState<{ x: number; y: number } | null>(null);
  const [internalRefresh, setInternalRefresh] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [sort, setSort] = useState<FileSortState | null>(null);
  const [treeMode, setTreeMode] = useState(true);
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(new Set());
  const [dirChildren, setDirChildren] = useState<Record<string, FileEntryDisplay[]>>({});
  const [dirLoading, setDirLoading] = useState<Set<string>>(new Set());
  const lastClickedRef = useRef<string | null>(null);

  // ── Column width resize (drag handles in the header) ──
  // Widths live in settings; during a drag we overlay local state so every
  // pointermove only re-renders this container (rows read CSS variables).
  // Listeners live on window so the drag keeps working when the pointer
  // leaves the 7px strip (or the window) — element capture alone is flaky
  // inside WKWebView for fast drags.
  const [dragWidths, setDragWidths] = useState<FileColumnWidths | null>(null);
  const widths = { ...DEFAULT_COLUMN_WIDTHS, ...fileColumnWidths, ...dragWidths };
  const dragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => dragCleanupRef.current?.(), []);
  const startColResize = (e: React.PointerEvent, col: keyof FileColumnWidths) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const base = { ...DEFAULT_COLUMN_WIDTHS, ...fileColumnWidths };
    const startWidth = Math.min(MAX_COL_WIDTH, Math.max(MIN_COL_WIDTH, base[col]));
    let moved = false;
    let latest: FileColumnWidths = { ...base };
    const onMove = (ev: PointerEvent) => {
      if (ev.buttons === 0) { onUp(); return; } // pointer released outside the window
      const next = Math.min(MAX_COL_WIDTH, Math.max(MIN_COL_WIDTH, Math.round(startWidth - (ev.clientX - startX))));
      if (next === (latest[col])) return;
      moved = true;
      latest = { ...base, [col]: next };
      setDragWidths(latest);
    };
    const onUp = () => {
      dragCleanupRef.current = null;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      if (moved) onColumnWidthsChange?.(latest);
      setDragWidths(null);
    };
    dragCleanupRef.current = onUp;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* optional; window listeners cover us */ }
  };
  const resetColWidth = (col: keyof FileColumnWidths) => {
    setDragWidths(null);
    onColumnWidthsChange?.({ ...DEFAULT_COLUMN_WIDTHS, ...fileColumnWidths, [col]: DEFAULT_COLUMN_WIDTHS[col] });
  };

  // Refs for stable callbacks (so memoized FileRow doesn't re-render on parent state changes)
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  // Flat view of every visible row (top level + expanded tree children) so
  // click/context/drag handlers and batch operations resolve any row.
  const filtered = useMemo(() => {
    const list = files.filter(f => f.name.toLowerCase().includes(query.toLowerCase()));
    return sort ? sortFileEntries(list, sort) : list;
  }, [files, query, sort]);
  const allVisible = useMemo(() => {
    const flatten = (entries: FileEntryDisplay[]): FileEntryDisplay[] => entries.flatMap(f => {
      const children = treeMode && expandedDirs.has(f.path) ? (dirChildren[f.path] ?? []) : [];
      const ordered = sort ? sortFileEntries(children, sort) : children;
      return [f, ...flatten(ordered)];
    });
    return flatten(filtered);
  }, [filtered, dirChildren, expandedDirs, treeMode, sort]);
  const filesRef = useRef(allVisible);
  filesRef.current = allVisible;
  const lastCtxMenu = useLast(ctxMenu);
  const lastEmptyMenu = useLast(emptyMenu);

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    setLoading(true); setError("");
    try {
      const result = type === "remote"
        ? await invoke<FileEntry[]>("sftp_list_files", { id: sessionId, path: currentPath })
        : await invoke<FileEntry[]>("local_list_files", { path: currentPath });
      if (request === requestRef.current) setFiles(result.map(addDisplayFields));
    } catch (e) {
      if (request === requestRef.current) { setFiles([]); setError(String(e)); }
    } finally { if (request === requestRef.current) setLoading(false); }
  }, [type, sessionId, currentPath]);

  useEffect(() => {
    if (type === "remote" && !sessionId) return;
    void load();
    return () => { requestRef.current++; };
  }, [type, sessionId, currentPath, refreshKey, internalRefresh, load]);

  // Expand/collapse a folder in tree mode; children are lazy-loaded once.
  const toggleDir = useCallback(async (path: string) => {
    setExpandedDirs(prev => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
    if (dirChildren[path] || dirLoading.has(path)) return;
    const request = requestRef.current;
    setDirLoading(prev => new Set(prev).add(path));
    try {
      const r = type === "remote"
        ? await invoke<FileEntry[]>("sftp_list_files", { id: sessionId, path })
        : await invoke<FileEntry[]>("local_list_files", { path });
      if (request !== requestRef.current) return;
      setDirChildren(prev => ({ ...prev, [path]: r.map(addDisplayFields) }));
    } catch (e) {
      if (request !== requestRef.current) return;
      showToast(`Could not open folder: ${e}`);
      setExpandedDirs(prev => { const next = new Set(prev); next.delete(path); return next; });
    } finally {
      setDirLoading(prev => {
        const next = new Set(prev);
        next.delete(path);
        return next;
      });
    }
  }, [type, sessionId, dirChildren, dirLoading]);

  // Clear selection when path changes or file list refreshes (transfers, etc.)
  useEffect(() => {
    setSelected(new Set());
    lastClickedRef.current = null;
    setExpandedDirs(new Set());
    setDirChildren({});
    setDirLoading(new Set());
  }, [type, sessionId, currentPath, refreshKey, internalRefresh]);

  // Close context menus on outside click or Escape
  useEffect(() => {
    if (!ctxMenu && !emptyMenu) return;
    const close = () => { setCtxMenu(null); setEmptyMenu(null); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    document.addEventListener("click", close);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("click", close); document.removeEventListener("keydown", onKey); };
  }, [ctxMenu, emptyMenu]);

  const up = () => {
    if (type === "local") {
      // Local paths may be POSIX, ~/ tilde, or Windows drive paths.
      const clean = currentPath.replace(/[\\/]+$/, "") || "/";
      if (clean === "/" || clean === "~" || /^[A-Za-z]:[\\/]?$/.test(clean)) return;
      if (!clean.includes("/") && !clean.includes("\\")) return;
      const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
      if (/^[A-Za-z]:/.test(clean) && idx <= 2) { onNavigate(clean.slice(0, 3)); return; }
      onNavigate(idx === 0 ? "/" : clean.slice(0, idx));
      return;
    }
    // Remote paths are usually POSIX, but a Windows SSH server's SFTP may
    // report "C:\Users\me" style paths. Handle both separators.
    const clean = currentPath.replace(/[\\/]+$/, "") || "/";
    // At root: nowhere to go
    if (clean === "/" || clean === "~" || /^[A-Za-z]:[\\/]?$/.test(clean)) return;
    // Find parent via last separator of either style
    const lastSlash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
    if (lastSlash < 0) {
      // No separator in path (shouldn't happen for absolute paths, but be safe)
      onNavigate("/");
      return;
    }
    // "C:\Users" (or "C:/Users") → drive root "C:\" / "C:/"
    if (/^[A-Za-z]:/.test(clean) && lastSlash <= 2) {
      onNavigate(clean.slice(0, 3));
      return;
    }
    if (lastSlash === 0) {
      // Parent is root (e.g., /Users → /)
      onNavigate("/");
      return;
    }
    // ~/foo/bar → ~/foo  OR  /a/b/c → /a/b
    const parent = clean.slice(0, lastSlash);
    onNavigate(parent || "/");
  };

  // Drag support is now in handleDragStart (stable callback)

  // ── Multi-select click handling (stable callbacks via refs — avoids re-rendering all FileRows) ──

  const handleRowClick = useCallback((e: React.MouseEvent, path: string) => {
    if (consumeDragClick()) return;
    if ((e.target as HTMLElement).closest('.fb-check-cell, button')) return;
    const curFiles = filesRef.current;
    const f = curFiles.find(x => x.path === path);
    if (!f) return;
    if (e.ctrlKey || e.metaKey) {
      setSelected(prev => {
        const next = new Set(prev);
        if (next.has(path)) next.delete(path);
        else next.add(path);
        return next;
      });
      lastClickedRef.current = path;
    } else if (e.shiftKey && lastClickedRef.current) {
      const start = curFiles.findIndex(x => x.path === lastClickedRef.current);
      const end = curFiles.findIndex(x => x.path === path);
      if (start >= 0 && end >= 0) {
        const [lo, hi] = start < end ? [start, end] : [end, start];
        const range = new Set<string>();
        for (let i = lo; i <= hi; i++) range.add(curFiles[i].path);
        setSelected(range);
      }
    } else {
      setSelected(new Set([path]));
      lastClickedRef.current = path;
    }
  }, []);

  const handleCheckClick = useCallback((_e: React.MouseEvent, path: string) => {
    if (consumeDragClick()) return;
    _e.stopPropagation();
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
    lastClickedRef.current = path;
  }, []);

  const handleRowDblClick = useCallback((path: string) => {
    if (consumeDragClick()) return;
    const curFiles = filesRef.current;
    const f = curFiles.find(x => x.path === path);
    if (!f) return;
    if (f.is_dir) onNavigate(f.path);
    else if (type === "remote" && onOpenFile) onOpenFile(sessionId, f.path);
  }, [type, sessionId, onNavigate, onOpenFile]);

  // Prepare an internal pointer-drag payload. This path does not depend on
  // WKWebView HTML5 drop events, which are intercepted by Tauri's native
  // file-drop handler while it is enabled for Finder drag-in.
  const handleRowMouseDown = useCallback((e: React.PointerEvent, path: string) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('.fb-check-cell, button')) return;
    // Prevent native text selection while the pointer drag may start.
    document.body.style.userSelect = "none";
    document.body.style.webkitUserSelect = "none";
    const curFiles = filesRef.current;
    const sel = selectedRef.current;
    const selectedVisible = curFiles.filter(ff => sel.has(ff.path));
    let payload: any[];
    if (selectedVisible.length > 1 && sel.has(path)) {
      const selectedFiles = topLevelSelection(selectedVisible);
      payload = selectedFiles.map(ff => ({ ...ff, _src: type === "remote" ? sessionId : "local" }));
    } else {
      const f = curFiles.find(x => x.path === path);
      if (!f) return;
      payload = [{ ...f, _src: type === "remote" ? sessionId : "local" }];
    }
    (window as any).__weterm_drag = payload;
    (window as any).__weterm_custom_drag = { startX: e.clientX, startY: e.clientY, moved: false };
    // Capture the pointer so pointermove/pointerup keep firing on this element
    // even if the row is re-rendered or the cursor crosses other elements.
    try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* optional */ }
    if (type === "remote") {
      (window as any).__weterm_pending_download = payload;
    }
  }, [type, sessionId]);

  const consumeDragClick = useCallback((): boolean => {
    if ((window as any).__weterm_just_dragged) {
      (window as any).__weterm_just_dragged = false;
      return true;
    }
    return false;
  }, []);

  const handleRowCtxMenu = useCallback((e: React.MouseEvent, path: string) => {
    e.preventDefault();
    e.stopPropagation();
    const curFiles = filesRef.current;
    const f = curFiles.find(x => x.path === path);
    if (!f) return;
    if (!selectedRef.current.has(path)) {
      setSelected(new Set([path]));
      lastClickedRef.current = path;
    }
    const p = clampMenuPoint(e.clientX, e.clientY);
    setCtxMenu({ x: p.x, y: p.y, file: f });
  }, []);

  const handleBodyClick = useCallback((e: React.MouseEvent) => {
    if (consumeDragClick()) return;
    if (!(e.target as HTMLElement).closest('.fb-row')) {
      setSelected(new Set());
      lastClickedRef.current = null;
    }
  }, []);

  // ── Batch operations (memoized to avoid O(n) filter on every render) ──
  const selectedFiles = useMemo(() => topLevelSelection(allVisible.filter(f => selected.has(f.path))), [allVisible, selected]);
  const confirmDelete = async (items: FileEntry[]) => {
    const targets = topLevelSelection(items);
    setCtxMenu(null);
    if (!targets.length || !await ask(`Permanently delete ${targets.length === 1 ? `“${targets[0].name}”` : `${targets.length} items`}? This cannot be undone.`, { title: type === "remote" ? "Delete from server" : "Delete local files", kind: "warning" })) return;
    if (targets.length === 1) onDelete?.(targets[0]); else onBatchDelete?.(targets);
    setSelected(new Set());
  };

  const renderTreeRows = (entries: FileEntryDisplay[], depth: number): React.ReactNode[] => {
    const rows: React.ReactNode[] = [];
    const ordered = sort ? sortFileEntries(entries, sort) : entries;
    for (const f of ordered) {
      const isExpanded = expandedDirs.has(f.path);
      rows.push(
        <TreeFileRow
          key={f.path}
          f={f}
          isSelected={selected.has(f.path)}
          showPerms={!!showFilePermissions}
          showOwner={!!showFileOwner}
          showModified={!!showFileModified}
          showSize={!!showFileSize}
          onRowClick={handleRowClick}
          onRowDblClick={handleRowDblClick}
          onCheckClick={handleCheckClick}
          onRowCtxMenu={handleRowCtxMenu}
          onRowMouseDown={handleRowMouseDown}
          depth={depth}
          isExpanded={isExpanded}
          onToggle={() => toggleDir(f.path)}
        />
      );
      if (f.is_dir && isExpanded) {
        if (dirLoading.has(f.path)) {
          rows.push(
            <div key={`${f.path}:loading`} className="fb-tree-loading" style={{ paddingLeft: 28 + depth * 14 }}>
              Loading...
            </div>
          );
        } else {
          rows.push(...renderTreeRows(dirChildren[f.path] ?? [], depth + 1));
        }
      }
    }
    return rows;
  };



  const toggleSort = (key: FileSortKey) => {
    setSort(prev => prev?.key === key
      ? { key, direction: prev.direction === "desc" ? "asc" : "desc" }
      : { key, direction: key === "name" ? "asc" : "desc" });
  };

  const sortHeader = (key: FileSortKey, label: string, className: string, resizeCol?: keyof FileColumnWidths) => {
    const active = sort?.key === key;
    return (
      <button
        type="button"
        className={`${className} fb-sort${active ? " active" : ""}`}
        onClick={() => toggleSort(key)}
        title={`Sort by ${label}${active ? (sort?.direction === "desc" ? " (descending)" : " (ascending)") : ""}`}
        aria-label={`Sort by ${label}`}
      >
        <span className="fb-sort-label">{label}</span>{active && <span className="fb-sort-ind" aria-hidden="true">{sort?.direction === "desc" ? "↓" : "↑"}</span>}
        {resizeCol && (
          <span
            className="fb-col-handle"
            data-col={resizeCol}
            role="separator"
            aria-orientation="vertical"
            aria-label={`Resize ${label} column`}
            title="Drag to resize — double-click to reset"
            onPointerDown={e => startColResize(e, resizeCol)}
            onDoubleClick={e => { e.stopPropagation(); resetColWidth(resizeCol); }}
            onClick={e => e.stopPropagation()}
          />
        )}
      </button>
    );
  };

  return (
    <div
      className="fb"
      aria-busy={loading}
      style={{
        "--fb-w-p": `${widths.perms}px`,
        "--fb-w-o": `${widths.owner}px`,
        "--fb-w-m": `${widths.modified}px`,
        "--fb-w-s": `${widths.size}px`,
      } as React.CSSProperties}
    >
      <div className="fb-toolbar">
        <button className="icon-btn" onClick={up} title="Parent folder" aria-label="Parent folder"><SFSymbol name="arrow.up" size={14} fallback={<ArrowUp size={14} />} /></button>
        <div className="fb-filter"><SFSymbol name="magnifyingglass" size={13} fallback={<Search size={13} />} /><input aria-label="Filter files" placeholder="Filter files…" value={query} onChange={e => setQuery(e.target.value)} onKeyDown={e => { if (e.key === "Escape") setQuery(""); }} /></div>
        <button className="icon-btn" onClick={() => setInternalRefresh(k => k + 1)} title="Refresh" aria-label="Refresh files"><SFSymbol name="arrow.clockwise" size={14} fallback={<RefreshCw size={14} />} /></button>
      </div>
      {error && <div className="fb-error" role="alert">{error}<button className="btn btn-sm btn-ghost" onClick={() => setInternalRefresh(k => k + 1)}>Retry</button></div>}
      {loading && <div className="fb-loading" role="status">Loading…</div>}
      <div className="fb-hdr">
        <span className="fb-check-hdr" onClick={() => {
          // Select-all toggle: if all visible entries are selected, deselect; otherwise select all
          const allSelected = allVisible.length > 0 && allVisible.every(f => selected.has(f.path));
          if (allSelected) {
            setSelected(new Set());
          } else {
            setSelected(new Set(allVisible.map(f => f.path)));
          }
          lastClickedRef.current = null;
        }} title={allVisible.length > 0 && allVisible.every(f => selected.has(f.path)) ? "Deselect all" : "Select all"}>
          <span className={`fb-check fb-check-all${allVisible.length > 0 && allVisible.every(f => selected.has(f.path)) ? " checked" : ""}${allVisible.length > 0 && !allVisible.every(f => selected.has(f.path)) && allVisible.some(f => selected.has(f.path)) ? " partial" : ""}`}>
            {allVisible.length > 0 && allVisible.every(f => selected.has(f.path))
              ? <Check size={12} strokeWidth={3} />
              : allVisible.some(f => selected.has(f.path))
                ? <Minus size={12} strokeWidth={3} />
                : null}
          </span>
        </span>
        {sortHeader("name", "Name", "fb-n")}
        {showFilePermissions && sortHeader("permissions", "Perms", "fb-p", "perms")}
        {showFileOwner && sortHeader("owner", "Owner", "fb-o", "owner")}
        {showFileModified && sortHeader("modified", "Modified", "fb-m", "modified")}
        {showFileSize && sortHeader("size", "Size", "fb-s", "size")}
        <button
          className="fb-tree-toggle"
          onClick={() => setTreeMode(m => !m)}
          title={treeMode ? "Switch to flat list" : "Switch to folder tree"}
          aria-label={treeMode ? "Flat list" : "Folder tree"}
        >
          {treeMode
            ? <SFSymbol name="list.bullet.indent" size={13} fallback={<ListTree size={13} />} />
            : <SFSymbol name="list.bullet" size={13} fallback={<List size={13} />} />}
        </button>
      </div>
      <div className="fb-body" onClick={handleBodyClick} onContextMenu={e => {
        if ((e.target as HTMLElement).closest('.fb-row')) return;
        e.preventDefault();
        const p = clampMenuPoint(e.clientX, e.clientY);
        setEmptyMenu({ x: p.x, y: p.y });
      }}>
        {(hasParentRow(currentPath, type === "local")) && (
          <div className="fb-row" onDoubleClick={up} title="Go to parent directory">
            <span className="fb-check-cell" />
            <span className="fb-n"><FileItemIcon isDirectory />..</span>
            {showFilePermissions && <span className="fb-p" />}
            {showFileOwner && <span className="fb-o" />}
            {showFileModified && <span className="fb-m" />}
            {showFileSize && <span className="fb-s" />}
            <span className="fb-toggle-spacer" aria-hidden="true" />
          </div>
        )}
        {!loading && (treeMode ? renderTreeRows(filtered, 0) : filtered.map(f => (
          <FileRow
            key={f.path}
            f={f}
            isSelected={selected.has(f.path)}
            showPerms={!!showFilePermissions}
            showOwner={!!showFileOwner}
            showModified={!!showFileModified}
            showSize={!!showFileSize}
            onRowClick={handleRowClick}
            onRowDblClick={handleRowDblClick}
            onCheckClick={handleCheckClick}
            onRowCtxMenu={handleRowCtxMenu}
            onRowMouseDown={handleRowMouseDown}
          />
        )))}
        {!filtered.length && !loading && !error && <div className="fb-empty">{query ? "No matching files" : "This folder is empty"}</div>}
      </div>

      {/* Batch action bar */}
      {selectedFiles.length > 0 && (
        <div className="fb-batch-bar">
          <span className="fb-batch-info">{selectedFiles.length} selected</span>
          <div className="fb-batch-actions">
            {type === "remote" && onBatchDownload && (
              <button className="btn btn-sm" onClick={() => { onBatchDownload(selectedFiles); setSelected(new Set()); }} title="Download selected items to local machine">
                <Download size={12} /> Download ({selectedFiles.length})
              </button>
            )}
            {type === "remote" && crossTargetName && onBatchTransferToRemote && (
              <button className="btn btn-sm" onClick={() => { onBatchTransferToRemote(selectedFiles); setSelected(new Set()); }} title={`Transfer selected items to ${crossTargetName}`}>
                <ArrowRightLeft size={12} /> Transfer to {crossTargetName} ({selectedFiles.length})
              </button>
            )}
            {type === "local" && onBatchUpload && (
              <button className="btn btn-sm" onClick={() => { onBatchUpload(selectedFiles); setSelected(new Set()); }} title="Upload selected items to remote server">
                <Upload size={12} /> Upload ({selectedFiles.length})
              </button>
            )}
            <button className="btn btn-sm btn-danger" onClick={() => { void confirmDelete(selectedFiles); }} title="Delete selected items">
              <Trash2 size={12} /> Delete
            </button>
          </div>
        </div>
      )}

      {/* Right-click context menu */}
      <SpringSurface show={!!ctxMenu} className="context-menu" style={{ left: lastCtxMenu?.x ?? 0, top: lastCtxMenu?.y ?? 0 }}>
        {lastCtxMenu && (selectedFiles.length > 1 ? (
          <>
            <div className="cm-item cm-batch-label">- {selectedFiles.length} selected -</div>
            {type === "remote" && onBatchDownload && (
              <div className="cm-item" onClick={() => { onBatchDownload(selectedFiles); setCtxMenu(null); setSelected(new Set()); }} title="Download selected items to local machine">
                <span className="cm-icon"><Download size={14} /></span>Download {selectedFiles.length} item(s)
              </div>
            )}
            {type === "remote" && crossTargetName && onBatchTransferToRemote && (
              <div className="cm-item" onClick={() => { onBatchTransferToRemote(selectedFiles); setCtxMenu(null); setSelected(new Set()); }} title={`Transfer to ${crossTargetName}`}>
                <span className="cm-icon"><ArrowRightLeft size={14} /></span>Transfer {selectedFiles.length} item(s)
              </div>
            )}
            {type === "local" && onBatchUpload && (
              <div className="cm-item" onClick={() => { onBatchUpload(selectedFiles); setCtxMenu(null); setSelected(new Set()); }} title="Upload selected items to remote server">
                <span className="cm-icon"><Upload size={14} /></span>Upload {selectedFiles.length} item(s)
              </div>
            )}
            <div className="cm-item" onClick={() => {
              const paths = selectedFiles.map(f => f.path).join('\n');
              navigator.clipboard.writeText(paths);
              setCtxMenu(null); setSelected(new Set());
            }} title="Copy selected file paths">
              <span className="cm-icon"><ClipboardCopy size={14} /></span>Copy Paths
            </div>
            <div className="cm-sep" />
            <div className="cm-item danger" onClick={() => { void confirmDelete(selectedFiles); }} title="Delete selected items">
              <span className="cm-icon"><Trash2 size={14} /></span>Delete {selectedFiles.length} item(s)
            </div>
          </>
        ) : (
          <>
            {type === "remote" ? (
              <>
                {onDownload && (
                  <div className="cm-item" onClick={() => { onDownload(lastCtxMenu.file); setCtxMenu(null); }} title="Download to local machine">
                    <span className="cm-icon"><Download size={14} /></span>Download
                  </div>
                )}
                {crossTargetName && onTransferToRemote && (
                  <div className="cm-item" onClick={() => { onTransferToRemote(lastCtxMenu.file); setCtxMenu(null); }} title={`Transfer to ${crossTargetName}`}>
                    <span className="cm-icon"><ArrowRightLeft size={14} /></span>Transfer to {crossTargetName}
                  </div>
                )}
                {!lastCtxMenu.file.is_dir && onOpenFile && (
                  <div className="cm-item" onClick={() => { onOpenFile(sessionId, lastCtxMenu.file.path); setCtxMenu(null); }} title="Open in text editor">
                    <span className="cm-icon"><Pencil size={14} /></span>Edit
                  </div>
                )}
                <div className="cm-item" onClick={() => {
                  navigator.clipboard.writeText(lastCtxMenu.file.path);
                  setCtxMenu(null);
                }} title="Copy full path to clipboard">
                  <span className="cm-icon"><ClipboardCopy size={14} /></span>Copy Path
                </div>
                {onCopy && <div className="cm-item" onClick={() => { onCopy(lastCtxMenu.file); setCtxMenu(null); }} title="Copy file to clipboard (for paste within Weterm)">
                  <span className="cm-icon"><ClipboardCopy size={14} /></span>Copy File
                </div>}
                {clipboardFile && (
                  <div className="cm-item" onClick={() => { onPaste?.(); setCtxMenu(null); }} title={`Paste "${clipboardFile.name}" into current directory`}>
                    <span className="cm-icon"><ClipboardCopy size={14} /></span>Paste "{clipboardFile.name}"
                  </div>
                )}
                <div className="cm-sep" />
                <div className="cm-item" onClick={() => { onRename?.(lastCtxMenu.file); setCtxMenu(null); }} title="Rename this item">
                  <span className="cm-icon"><Pencil size={14} /></span>Rename
                </div>
                <div className="cm-item danger" onClick={() => { void confirmDelete([lastCtxMenu.file]); }} title="Delete this item">
                  <span className="cm-icon"><Trash2 size={14} /></span>Delete
                </div>
              </>
            ) : (
              <>
                {onUpload && (
                  <div className="cm-item" onClick={() => { onUpload(lastCtxMenu.file); setCtxMenu(null); }} title="Upload to connected remote server">
                    <span className="cm-icon"><Upload size={14} /></span>Upload to Remote
                  </div>
                )}
                <div className="cm-item" onClick={() => {
                  navigator.clipboard.writeText(lastCtxMenu.file.path);
                  setCtxMenu(null);
                }} title="Copy full path to clipboard">
                  <span className="cm-icon"><ClipboardCopy size={14} /></span>Copy Path
                </div>
                {onCopy && <div className="cm-item" onClick={() => { onCopy(lastCtxMenu.file); setCtxMenu(null); }} title="Copy file to clipboard (for paste within Weterm)">
                  <span className="cm-icon"><ClipboardCopy size={14} /></span>Copy File
                </div>}
                <div className="cm-sep" />
                <div className="cm-item" onClick={() => { onRename?.(lastCtxMenu.file); setCtxMenu(null); }} title="Rename this item">
                  <span className="cm-icon"><Pencil size={14} /></span>Rename
                </div>
                <div className="cm-item danger" onClick={() => { void confirmDelete([lastCtxMenu.file]); }} title="Delete this item">
                  <span className="cm-icon"><Trash2 size={14} /></span>Delete
                </div>
              </>
            )}
          </>
        ))}
        {lastCtxMenu && (
          <>
            <div className="cm-sep" />
            <div className="cm-item" onClick={() => { setInternalRefresh(k => k + 1); setCtxMenu(null); }} title="Refresh file list">
              <span className="cm-icon"><RefreshCw size={14} /></span>Refresh
            </div>
          </>
        )}
      </SpringSurface>

      {/* Empty-space right-click menu */}
      <SpringSurface show={!!emptyMenu} className="context-menu" style={{ left: lastEmptyMenu?.x ?? 0, top: lastEmptyMenu?.y ?? 0 }}>
        {clipboardFile && onPaste && <div className="cm-item" onClick={() => { onPaste(); setEmptyMenu(null); }}><ClipboardCopy size={14} /> Paste “{clipboardFile.name}”</div>}
        <div className="cm-item" onClick={() => { onNewFolder?.(); setEmptyMenu(null); }} title="Create a new folder">
          <span className="cm-icon"><FolderPlus size={14} /></span>New Folder
        </div>
        <div className="cm-item" onClick={() => {
          navigator.clipboard.writeText(currentPath);
          setEmptyMenu(null);
        }} title="Copy current directory path">
          <span className="cm-icon"><ClipboardCopy size={14} /></span>Copy Folder Path
        </div>
        <div className="cm-sep" />
        <div className="cm-item" onClick={() => { setInternalRefresh(k => k + 1); setEmptyMenu(null); }} title="Refresh file list">
          <span className="cm-icon"><RefreshCw size={14} /></span>Refresh
        </div>
      </SpringSurface>
    </div>
  );
});
