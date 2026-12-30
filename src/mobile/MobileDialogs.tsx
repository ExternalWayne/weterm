import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ShieldAlert, X } from "lucide-react";

export interface HostKeyProbe {
  host: string;
  port: number;
  known: boolean;
  challengeId: string | null;
  keyType: string;
  fingerprint: string;
}

export function HostKeyDialog({
  probe,
  onAnswer,
}: {
  probe: HostKeyProbe;
  onAnswer: (accept: boolean) => void;
}) {
  return (
    <div className="m-overlay" role="dialog" aria-modal="true" aria-label="Confirm host key">
      <div className="m-sheet m-hostkey">
        <div className="m-sheet-handle" />
        <div className="m-hostkey-icon"><ShieldAlert size={26} /></div>
        <h2>Confirm host key</h2>
        <p className="m-hostkey-lead">
          The authenticity of <b>{probe.host}:{probe.port}</b> could not be verified yet.
          Check the SHA-256 fingerprint against the server administrator before trusting it.
        </p>
        <dl className="m-hostkey-meta">
          <div><dt>Host</dt><dd>{probe.host}:{probe.port}</dd></div>
          <div><dt>Key type</dt><dd>{probe.keyType}</dd></div>
          <div><dt>Fingerprint</dt><dd className="m-fingerprint">{probe.fingerprint}</dd></div>
        </dl>
        <div className="m-sheet-actions">
          <button className="m-btn m-btn-ghost" onClick={() => onAnswer(false)}>Cancel</button>
          <button className="m-btn m-btn-primary" onClick={() => onAnswer(true)}>Trust &amp; Connect</button>
        </div>
      </div>
    </div>
  );
}

export interface ActionItem {
  label: string;
  icon?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

export function ActionSheet({
  open,
  title,
  subtitle,
  actions,
  onClose,
}: {
  open: boolean;
  title?: string;
  subtitle?: string;
  actions: ActionItem[];
  onClose: () => void;
}) {
  if (!open) return null;
  return (
    <div className="m-overlay m-overlay-bottom" role="dialog" aria-modal="true" onClick={onClose}>
      <div className="m-sheet m-action-sheet" onClick={e => e.stopPropagation()}>
        <div className="m-sheet-handle" />
        {title && (
          <div className="m-action-head">
            <div className="m-action-title">{title}</div>
            {subtitle && <div className="m-action-sub">{subtitle}</div>}
          </div>
        )}
        <div className="m-action-list">
          {actions.map((action, index) => (
            <button
              key={index}
              className={`m-action-item${action.danger ? " danger" : ""}`}
              disabled={action.disabled}
              onClick={() => { onClose(); action.onSelect(); }}
            >
              {action.icon && <span className="m-action-icon">{action.icon}</span>}
              <span>{action.label}</span>
            </button>
          ))}
        </div>
        <button className="m-action-cancel" onClick={onClose}>Cancel</button>
      </div>
    </div>
  );
}

export function PromptDialog({
  open,
  title,
  label,
  initialValue,
  confirmText = "OK",
  validate,
  onSubmit,
  onClose,
}: {
  open: boolean;
  title: string;
  label: string;
  initialValue: string;
  confirmText?: string;
  validate?: (value: string) => string | null;
  onSubmit: (value: string) => Promise<void> | void;
  onClose: () => void;
}) {
  const [value, setValue] = useState(initialValue);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const wasOpen = useRef(false);

  useEffect(() => {
    if (open && !wasOpen.current) {
      setValue(initialValue);
      setError("");
      setBusy(false);
      // On iOS, focusing an input programmatically does not raise the software
      // keyboard; worse, the field becomes focused-but-silent and tapping it
      // no longer triggers the keyboard. Let the user's tap focus it instead.
      const ua = navigator.userAgent;
      const isIOS = /iPhone|iPad|iPod/.test(ua)
        || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
      if (!isIOS) {
        setTimeout(() => {
          inputRef.current?.focus();
          inputRef.current?.select();
        }, 60);
      }
    }
    wasOpen.current = open;
  }, [open, initialValue]);

  if (!open) return null;

  const submit = async () => {
    const trimmed = value.trim();
    if (!trimmed || busy) return;
    const problem = validate?.(trimmed);
    if (problem) { setError(problem); return; }
    setBusy(true);
    setError("");
    try {
      await onSubmit(trimmed);
      onClose();
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  };

  return (
    <div className="m-overlay" role="dialog" aria-modal="true" onClick={busy ? undefined : onClose}>
      <div className="m-sheet m-prompt" onClick={e => e.stopPropagation()}>
        <div className="m-sheet-handle" />
        <div className="m-prompt-head">
          <h2>{title}</h2>
          <button className="m-icon-btn" onClick={onClose} disabled={busy} aria-label="Close"><X size={18} /></button>
        </div>
        <label className="m-field">
          <span>{label}</span>
          <input
            ref={inputRef}
            value={value}
            onChange={e => setValue(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") void submit(); }}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
        </label>
        {error && <div className="m-error">{error}</div>}
        <div className="m-sheet-actions">
          <button className="m-btn m-btn-ghost" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="m-btn m-btn-primary" onClick={() => void submit()} disabled={busy || !value.trim()}>
            {busy ? "Working…" : confirmText}
          </button>
        </div>
      </div>
    </div>
  );
}

export function LoadingOverlay({ message }: { message: string }) {
  return (
    <div className="m-overlay m-overlay-solid" role="status" aria-live="polite">
      <div className="m-spinner" />
      <div className="m-loading-text">{message}</div>
    </div>
  );
}
