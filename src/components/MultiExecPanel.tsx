import { useState, useEffect } from "react";
import { Radio, Send, X } from "lucide-react";
import type { SessionConfig } from "../types";
import { Modal } from "../ui/spring";

interface Props {
  show: boolean;
  sessions: SessionConfig[];
  onClose: () => void;
  onBroadcast: (targets: SessionConfig[], command: string) => Promise<void>;
}

export default function MultiExecPanel({ show, sessions, onClose, onBroadcast }: Props) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [command, setCommand] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (show) {
      setSelected(new Set());
      setCommand("");
      setBusy(false);
    }
  }, [show]);

  const toggle = (id: string) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const run = async () => {
    const targets = sessions.filter(s => selected.has(s.id));
    const cmd = command.trim();
    if (!cmd || targets.length === 0 || busy) return;
    setBusy(true);
    try {
      await onBroadcast(targets, cmd);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const allChecked = sessions.length > 0 && selected.size === sessions.length;

  return (
    <Modal show={show} onClose={onClose} className="multiexec-panel">
      <div className="settings-header">
        <h3>MultiExec</h3>
        <button className="settings-close" onClick={onClose} aria-label="Close MultiExec"><X size={15} /></button>
      </div>

      <div className="multiexec-body">
        <div className="cp-section-title">
          Targets ({selected.size}/{sessions.length})
        </div>
        <div className="multiexec-targets">
          {sessions.length === 0 ? (
            <div className="cp-empty">No active sessions</div>
          ) : (
            <>
              <label className="multiexec-all">
                <input type="checkbox" checked={allChecked}
                  onChange={e => setSelected(e.target.checked ? new Set(sessions.map(s => s.id)) : new Set())} />
                <span>Select all</span>
              </label>
              {sessions.map(s => (
                <label key={s.id} className="multiexec-target">
                  <input type="checkbox" checked={selected.has(s.id)} onChange={() => toggle(s.id)} />
                  <Radio size={13} className="multiexec-radio" />
                  <span className="multiexec-name">{s.name}</span>
                  <span className="multiexec-detail">{s.username}@{s.host}:{s.port}</span>
                </label>
              ))}
            </>
          )}
        </div>

        <div className="cp-section-title" style={{ marginTop: 14 }}>Command</div>
        <textarea
          className="multiexec-input"
          value={command}
          onChange={e => setCommand(e.target.value)}
          placeholder="Command sent to every selected session, e.g. tail -f /var/log/nginx/access.log"
          rows={3}
          onKeyDown={e => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") run();
          }}
        />

        <div className="cp-form-actions" style={{ justifyContent: "space-between" }}>
          <span className="multiexec-hint">
            {selected.size > 0 && command.trim() ? `Will send to ${selected.size} session${selected.size > 1 ? "s" : ""}` : "Choose targets and a command"}
          </span>
          <button className="btn btn-sm" onClick={run} disabled={busy || selected.size === 0 || !command.trim()}>
            <Send size={13} /> {busy ? "Sending..." : "Run"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
