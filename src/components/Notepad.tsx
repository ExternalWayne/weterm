import { useState, useEffect, useRef, useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { save, open, ask } from "@tauri-apps/plugin-dialog";
import { Download, FilePlus2, FileText, FileUp, FolderOpen, NotebookPen, Save, X } from "lucide-react";
import type { NotepadFileInfo } from "../types";
import { showToast } from "../toastStore";
import { validateLocalFileName } from "../logic";
import { joinLocalPath, pathBaseName, defaultMonoFontStack } from "../platform";
import { SpringSurface } from "../ui/spring";

const LAST_FILE_KEY = "weterm_notepad_last_file";
const draftKey = (dir: string, name: string) => `weterm:draft:${JSON.stringify([dir, name])}`;
interface Props { savePath: string; height?: number; fontFamily?: string; fontSize?: number; }
interface Note { dir: string; name: string; text: string; revision: number; dirty: boolean; }

export default function Notepad({ savePath, height, fontFamily, fontSize }: Props) {
  const [content, setContent] = useState("");
  const [fileName, setFileName] = useState("notes.txt");
  const [files, setFiles] = useState<NotepadFileInfo[]>([]);
  const [showFiles, setShowFiles] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(true);
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameName, setRenameName] = useState("");
  const noteRef = useRef<Note>({ dir: savePath, name: "notes.txt", text: "", revision: 0, dirty: false });
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const operationRef = useRef(false);
  const renameRef = useRef(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  const refreshFiles = useCallback(() => {
    invoke<NotepadFileInfo[]>("list_notepad_files", { dirPath: savePath }).then(setFiles).catch(e => showToast(`Cannot list notes: ${e}`));
  }, [savePath]);

  const persist = useCallback((snapshot: Note): Promise<void> => {
    if (!snapshot.dirty) return Promise.resolve();
    const operation = queue.current.catch(() => {}).then(async () => {
      setSaving(true);
      try {
        await invoke("save_notepad", { dirPath: snapshot.dir, fileName: snapshot.name, content: snapshot.text });
        const current = noteRef.current;
        if (current.dir === snapshot.dir && current.name === snapshot.name && current.revision === snapshot.revision) {
          current.dirty = false; setSaved(true);
          localStorage.removeItem(draftKey(snapshot.dir, snapshot.name));
        }
      } finally { setSaving(false); }
    });
    queue.current = operation;
    return operation;
  }, []);

  const flush = useCallback(async () => {
    if (saveTimerRef.current) { clearTimeout(saveTimerRef.current); saveTimerRef.current = null; }
    await persist({ ...noteRef.current });
  }, [persist]);

  const selectNote = useCallback((dir: string, name: string, text: string, dirty = false) => {
    const revision = noteRef.current.revision + 1;
    noteRef.current = { dir, name, text, revision, dirty };
    setContent(text); setFileName(name); setSaved(!dirty); setReady(true); setShowFiles(false);
    localStorage.setItem(LAST_FILE_KEY, name);
  }, []);

  useEffect(() => {
    let disposed = false;
    setReady(false);
    setLoadError("");
    (async () => {
      await flush();
      const list = await invoke<NotepadFileInfo[]>("list_notepad_files", { dirPath: savePath });
      if (disposed) return;
      setFiles(list);
      const last = localStorage.getItem(LAST_FILE_KEY) || "notes.txt";
      const draft = localStorage.getItem(draftKey(savePath, last));
      const name = draft !== null || list.some(f => f.name === last) ? last : list[0]?.name || "notes.txt";
      const text = draft ?? await invoke<string>("load_notepad", { dirPath: savePath, fileName: name });
      if (!disposed) {
        setLoadError("");
        selectNote(savePath, name, text, draft !== null);
      }
    })().catch(e => {
      if (!disposed) {
        setLoadError(String(e));
        showToast(`Cannot load notes: ${e}`);
      }
    });
    return () => { disposed = true; void flush().catch(e => showToast(`Notes remain in a recovery draft: ${e}`)); };
  }, [savePath, flush, selectNote, reloadKey]);

  const changeContent = useCallback((text: string) => {
    const note = { ...noteRef.current, text, revision: noteRef.current.revision + 1, dirty: true };
    noteRef.current = note; setContent(text); setSaved(false);
    try { localStorage.setItem(draftKey(note.dir, note.name), text); }
    catch { showToast("Recovery draft is full; save this note to disk"); }
  }, []);

  useEffect(() => {
    if (!ready || saved) return;
    saveTimerRef.current = setTimeout(() => {
      void flush().then(refreshFiles).catch(e => showToast(`Autosave failed; draft retained: ${e}`));
    }, 1500);
    return () => { if (saveTimerRef.current) clearTimeout(saveTimerRef.current); };
  }, [content, ready, saved, flush, refreshFiles]);

  const runOperation = async (operation: () => Promise<void>) => {
    if (operationRef.current) return;
    operationRef.current = true; setReady(false);
    try { await flush(); await operation(); }
    catch (e) { showToast(String(e)); }
    finally { operationRef.current = false; setReady(true); }
  };
  const loadFile = (name: string) => runOperation(async () => {
    const text = await invoke<string>("load_notepad", { dirPath: savePath, fileName: name });
    selectNote(savePath, name, text);
  });
  const handleSave = () => runOperation(async () => { refreshFiles(); });
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") { e.preventDefault(); e.stopPropagation(); void handleSave(); }
  };
  const handleSaveAs = () => runOperation(async () => {
    const snapshot = { ...noteRef.current };
    const path = await save({ defaultPath: snapshot.name, filters: [{ name: "Text Files", extensions: ["txt"] }] });
    if (path) { await invoke("export_notepad", { content: snapshot.text, path }); showToast("Note exported", "info"); }
  });
  const handleBrowseFiles = () => runOperation(async () => {
    const result = await open({ multiple: false });
    const path = Array.isArray(result) ? result[0] : result;
    if (!path) return;
    const text = await invoke<string>("local_read_file", { path });
    const original = pathBaseName(path) || "imported";
    // Import into a new internal document; never overwrite an existing note.
    const name = `${original.replace(/\.txt$/i, "")}-${Date.now()}.txt`;
    selectNote(savePath, name, text, true);
    changeContent(text);
    await flush(); refreshFiles();
  });
  const handleNewFile = () => runOperation(async () => {
    const name = `new-${Date.now()}.txt`;
    selectNote(savePath, name, "", true);
    await flush(); refreshFiles();
  });
  const startRename = () => { setRenameName(fileName); renameRef.current = false; setRenaming(true); };
  const confirmRename = async () => {
    if (renameRef.current) return;
    renameRef.current = true;
    const name = renameName.trim().endsWith(".txt") ? renameName.trim() : renameName.trim() + ".txt";
    const invalid = validateLocalFileName(renameName.trim());
    if (invalid) { showToast(invalid); renameRef.current = false; return; }
    if (name === fileName) { setRenaming(false); return; }
    await runOperation(async () => {
      if (!files.some(f => f.name === fileName)) await invoke("save_notepad", { dirPath: savePath, fileName, content: noteRef.current.text });
      await invoke("local_rename", { oldPath: joinLocalPath(savePath, fileName), newPath: joinLocalPath(savePath, name) });
      selectNote(savePath, name, noteRef.current.text); refreshFiles();
    });
    setRenaming(false);
  };
  const handleDeleteFile = async (name: string) => {
    if (!await ask(`Permanently delete “${name}”?`, { title: "Delete note", kind: "warning" })) return;
    await runOperation(async () => {
      await invoke("delete_notepad_file", { dirPath: savePath, fileName: name });
      localStorage.removeItem(draftKey(savePath, name));
      if (noteRef.current.name === name) selectNote(savePath, `new-${Date.now()}.txt`, "");
      refreshFiles();
    });
  };
  const notepadFont = `${fontSize ?? 12}px/1.55 ${fontFamily || defaultMonoFontStack()}`;
  const applyDroppedData = useCallback(async (data: any) => {
    if (!data?.path) return;
    const target = { ...noteRef.current };
    let addition = data.path;
    if (!data.is_dir && data._src === "local") {
      try { addition = `// ${data.path}\n` + await invoke<string>("local_read_file", { path: data.path }); }
      catch (e) { showToast(`Could not read dropped file: ${e}`); return; }
    }
    if (noteRef.current.name !== target.name || noteRef.current.dir !== target.dir) return;
    const current = noteRef.current.text;
    changeContent(current + (current ? "\n" : "") + addition);
  }, [changeContent]);
  const handleDropOnNotepad = async (e: React.DragEvent) => {
    e.preventDefault(); e.stopPropagation();
    const raw = e.dataTransfer.getData("text/plain");
    try {
      const data = raw.startsWith("weterm-batch:") ? JSON.parse(raw.slice("weterm-batch:".length)) : raw.startsWith("weterm:") ? [JSON.parse(raw.slice(7))] : [];
      for (const item of data) await applyDroppedData(item);
    } catch (e) { showToast(`Cannot insert dropped item: ${e}`); }
  };
  useEffect(() => {
    const el = wrapRef.current;
    const drop = async (e: Event) => { for (const item of (e as CustomEvent).detail ?? []) await applyDroppedData(item); };
    el?.addEventListener("weterm-pointer-drop", drop);
    return () => el?.removeEventListener("weterm-pointer-drop", drop);
  }, [applyDroppedData]);
  return (
    <div ref={wrapRef} data-drop-zone="notepad" className={`notepad-wrap ${dragOver ? "np-drop-highlight" : ""}`} style={{ flex: height !== undefined ? `0 0 ${height}px` : "0 0 160px" }}
      onDragEnter={e => { e.preventDefault(); setDragOver(true); }}
      onDragOver={e => { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; }}
      onDragLeave={e => {
        if (e.currentTarget === e.target || !e.currentTarget.contains(e.relatedTarget as Node)) {
          setDragOver(false);
        }
      }}
      onDrop={e => { setDragOver(false); handleDropOnNotepad(e); }}>
      {/* Header */}
      <div className="al-header">
        <span
          className="np-header-title"
          onClick={() => { refreshFiles(); setShowFiles(!showFiles); }}
          title="Browse saved documents"
        >
          <NotebookPen size={13} style={{ color: "var(--ac2)" }} /> Notepad
          {renaming ? (
            <input
              className="np-rename-input"
              value={renameName}
              onChange={e => setRenameName(e.target.value)}
              onKeyDown={e => { if (e.key === "Enter") confirmRename(); if (e.key === "Escape") { renameRef.current = true; setRenaming(false); } }}

              autoFocus
              onClick={e => e.stopPropagation()}
            />
          ) : (
            <span
              className="np-filename"
              onClick={e => { e.stopPropagation(); startRename(); }}
              title="Click to rename"
            >{fileName}</span>
          )}
          <span className="np-save-status">{saving ? "Saving…" : saved ? "Saved" : "Unsaved"}</span>
        </span>
      </div>
      {/* Toolbar — wraps when panel is narrow */}
      <div className="np-toolbar">
        <button onClick={() => { refreshFiles(); setShowFiles(!showFiles); }} title="Browse saved documents" className="icon-btn"><FolderOpen size={14} /></button>
        <button onClick={handleNewFile} title="Create a new document" className="icon-btn"><FilePlus2 size={14} /></button>
        <button onClick={handleBrowseFiles} title="Open a file from your computer" className="icon-btn"><FileUp size={14} /></button>
        <button onClick={handleSave} title="Save to Weterm notepad" className="icon-btn"><Save size={14} /></button>
        <button onClick={handleSaveAs} title="Export to a file on your computer" className="icon-btn"><Download size={14} /></button>
      </div>
      {loadError && (
        <div className="fb-error" role="alert">
          Cannot load notes: {loadError}
          <button className="btn btn-sm btn-ghost" onClick={() => setReloadKey(k => k + 1)}>Retry</button>
        </div>
      )}

      {/* File list dropdown */}
      <SpringSurface show={showFiles} className="np-file-list">
        {files.length === 0 ? (
          <div className="al-empty">No saved documents</div>
        ) : (
          files.map(f => (
            <div key={f.name} className={`np-file-item${f.name === fileName ? " active" : ""}`}>
              <span className="np-file-info" onClick={() => loadFile(f.name)}>
                <FileText size={13} style={{ color: "var(--fg3)" }} /> {f.name}
                <span className="np-file-meta">{f.modified}</span>
              </span>
              <button className="np-file-delete" onClick={e => { e.stopPropagation(); handleDeleteFile(f.name); }} title="Delete document"
                aria-label={`Delete ${f.name}`}><X size={12} /></button>
            </div>
          ))
        )}
      </SpringSurface>

      <textarea
        className="notepad-area"
        value={content}
        onChange={e => changeContent(e.target.value)}
        disabled={!ready}
        aria-label="Notepad"
        onKeyDown={handleKeyDown}
        placeholder="Click here to type notes... (auto-saves, Ctrl+S to save)"
        style={{ font: notepadFont }}
      />
    </div>
  );
}
