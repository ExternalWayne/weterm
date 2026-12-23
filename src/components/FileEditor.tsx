import { useState, useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ask } from "@tauri-apps/plugin-dialog";
import { Save, Undo2, X } from "lucide-react";

interface Props { sessionId: string; path: string; fileName: string; onClose: () => void; onSaved?: () => void; onDirtyChange?: (dirty: boolean) => void }

export default function FileEditor({ sessionId, path, fileName, onClose, onSaved, onDirtyChange }: Props) {
  const [content, setContent] = useState("");
  const [orig, setOrig] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [loadFailed, setLoadFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const savingRef = useRef(false);
  const dirty = content !== orig;
  useEffect(() => { onDirtyChange?.(dirty || saving); }, [dirty, saving, onDirtyChange]);
  useEffect(() => {
    let disposed = false;
    setLoading(true); setLoadFailed(false); setError("");
    invoke<string>("sftp_read_file", { id: sessionId, path }).then(text => {
      if (!disposed) { setContent(text); setOrig(text); }
    }).catch(e => {
      if (!disposed) { setLoadFailed(true); setError(String(e)); }
    }).finally(() => { if (!disposed) setLoading(false); });
    return () => { disposed = true; };
  }, [sessionId, path, retry]);

  const save = async () => {
    if (loading || loadFailed || savingRef.current || !dirty) return;
    savingRef.current = true; setSaving(true); setError("");
    const snapshot = content;
    try {
      await invoke("sftp_write_file", { id: sessionId, path, content: snapshot });
      setOrig(snapshot); onSaved?.();
    } catch (e) { setError(String(e)); }
    finally { savingRef.current = false; setSaving(false); }
  };
  const close = async () => {
    if (savingRef.current) return;
    if (dirty && !await ask(`Discard unsaved changes to “${fileName}”?`, { title: "Unsaved changes", kind: "warning" })) return;
    onClose();
  };
  return (
    <div className="editor" onKeyDown={e => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") { e.preventDefault(); e.stopPropagation(); void save(); }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "w") { e.preventDefault(); e.stopPropagation(); void close(); }
    }}>
      <div className="editor-bar">
        <div className="editor-identity"><span className="editor-file">{fileName}{dirty ? " •" : ""}</span><span className="editor-path" title={path}>{path}</span></div>
        <div className="editor-actions">
          <button className="btn btn-sm" onClick={save} disabled={!dirty || loading || loadFailed || saving}><Save size={12} />{saving ? "Saving…" : "Save"}</button>
          <button className="btn btn-sm btn-ghost" disabled={!dirty || saving} onClick={async () => {
            if (await ask("Discard all unsaved changes?", { title: "Revert file", kind: "warning" })) setContent(orig);
          }}><Undo2 size={12} /> Revert</button>
          <button className="btn btn-sm btn-ghost" onClick={close} disabled={saving}><X size={12} /> Close</button>
        </div>
      </div>
      {error && <div className="error editor-error" role="alert">{error}{loadFailed && <button className="btn btn-sm btn-ghost" onClick={() => setRetry(n => n + 1)}>Retry</button>}</div>}
      {loading ? <div className="editor-load" role="status">Loading file…</div> : !loadFailed &&
        <textarea aria-label={`Edit ${fileName}`} className="editor-text" value={content} onChange={e => {
          setContent(e.target.value);
          onDirtyChange?.(e.target.value !== orig || savingRef.current);
        }} spellCheck={false} />}
    </div>
  );
}
