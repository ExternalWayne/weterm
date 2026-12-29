import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import {
  ArrowLeftRight, ChevronRight, Eye, EyeOff, FolderOpen, KeyRound, Pencil, Plus, Power, Server, Trash2, Wifi, X,
} from "lucide-react";
import type { SavedConnection } from "../types";
import { normalizeHost, validateConnection } from "../logic";
import { fileUriToPath, pathBaseName } from "../platform";
import { showToast } from "../toastStore";
import type { ConnectFormValues, MobileSessionInfo } from "./types";

export interface OpenFormRequest {
  nonce: number;
  saved?: SavedConnection;
  message?: string;
}

interface Props {
  history: SavedConnection[];
  sessions: MobileSessionInfo[];
  activeId: string | null;
  connect: (values: ConnectFormValues, saved?: SavedConnection) => Promise<void>;
  connectSaved: (saved: SavedConnection) => Promise<void>;
  disconnect: (id: string) => Promise<void>;
  deleteSaved: (saved: SavedConnection) => Promise<void>;
  onResume: (id: string) => void;
  openFormRequest: OpenFormRequest | null;
  transferCount: number;
  onOpenTransfers: () => void;
}

function emptyForm(): ConnectFormValues {
  return { name: "", host: "", port: 22, username: "", authType: "password", password: "", keyPath: "" };
}

export default function MobileHome({
  history, sessions, activeId, connect, connectSaved, disconnect, deleteSaved, onResume, openFormRequest,
  transferCount, onOpenTransfers,
}: Props) {
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<SavedConnection | null>(null);
  const [form, setForm] = useState<ConnectFormValues>(emptyForm());
  const [portText, setPortText] = useState("22");
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [busySavedId, setBusySavedId] = useState<string | null>(null);
  const [error, setError] = useState("");

  const sortedHistory = useMemo(
    () => [...history].sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0) || a.name.localeCompare(b.name)),
    [history],
  );

  const openForm = (saved?: SavedConnection, message?: string) => {
    setEditing(saved ?? null);
    if (saved) {
      setForm({
        name: saved.name,
        host: saved.host,
        port: saved.port,
        username: saved.username,
        authType: saved.authType === "key" ? "key" : "password",
        password: "",
        keyPath: saved.keyPath ?? "",
      });
      setPortText(String(saved.port));
    } else {
      setForm(emptyForm());
      setPortText("22");
    }
    setShowPassword(false);
    setBusy(false);
    setError(message ?? "");
    setFormOpen(true);
  };

  const closeForm = () => {
    if (busy) return;
    setFormOpen(false);
    setEditing(null);
    setError("");
  };

  useEffect(() => {
    if (!openFormRequest) return;
    openForm(openFormRequest.saved, openFormRequest.message);
    // Only react to a fresh request token.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openFormRequest?.nonce]);

  const update = <K extends keyof ConnectFormValues>(key: K, value: ConnectFormValues[K]) => {
    setForm(prev => ({ ...prev, [key]: value }));
  };

  const pickKey = async () => {
    try {
      const result = await open({ multiple: false, title: "Choose private key" });
      const picked = Array.isArray(result) ? result[0] : result;
      if (typeof picked !== "string" || !picked) return;
      // iOS pickers return file:// URLs; desktop pickers return plain paths.
      const pickedPath = fileUriToPath(picked);
      // Pickers on iOS hand back a copy in a purgeable cache folder; import
      // the key into app storage so saved connections keep working.
      try {
        const stored = await invoke<string>("import_key_file", {
          source: pickedPath,
          name: pathBaseName(pickedPath) || "id_key",
        });
        update("keyPath", stored);
      } catch (e) {
        showToast(`Could not import key file: ${e}`);
        update("keyPath", pickedPath);
      }
    } catch (e) {
      showToast(`Could not open file picker: ${e}`);
    }
  };

  const submit = async () => {
    if (busy) return;
    const port = Number(portText);
    const host = normalizeHost(form.host);
    const problem = validateConnection(host, form.username, port, form.authType, form.keyPath);
    if (problem) { setError(problem); return; }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setError("Port must be between 1 and 65535");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await connect({
        ...form,
        name: form.name.trim() || `${form.username.trim()}@${host}`,
        host,
        port,
        username: form.username.trim(),
        keyPath: form.keyPath.trim(),
      }, editing ?? undefined);
      setFormOpen(false);
      setEditing(null);
      setForm(emptyForm());
      setPortText("22");
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const tapSaved = async (saved: SavedConnection) => {
    if (busySavedId) return;
    setBusySavedId(keyOf(saved));
    try {
      await connectSaved(saved);
    } catch (e) {
      showToast(String(e));
    } finally {
      setBusySavedId(null);
    }
  };

  const keyOf = (saved: SavedConnection) => `${saved.username}@${saved.host}:${saved.port}`;

  return (
    <div className="m-home">
      <header className="m-home-head">
        <div>
          <h1>Weterm</h1>
          <p>SSH &amp; SFTP for iPhone</p>
        </div>
        <div className="m-home-actions">
          <button
            className="m-home-icon-btn"
            onClick={onOpenTransfers}
            aria-label={`Transfers${transferCount > 0 ? ` (${transferCount} active)` : ""}`}
          >
            <ArrowLeftRight size={19} />
            {transferCount > 0 && <span className="m-home-badge">{transferCount}</span>}
          </button>
          <button className="m-btn m-btn-primary m-btn-sm" onClick={() => openForm()}>
            <Plus size={16} /> New
          </button>
        </div>
      </header>

      <div className="m-home-scroll">
        {sessions.length > 0 && (
          <section className="m-section">
            <h2 className="m-section-title">Active sessions</h2>
            <div className="m-card-list">
              {sessions.map(session => (
                <div key={session.id} className={`m-conn-row active${activeId === session.id ? " current" : ""}`}>
                  <button
                    className="m-conn-main"
                    onClick={() => onResume(session.id)}
                  >
                    <span className="m-status-dot online" />
                    <span className="m-conn-text">
                      <span className="m-conn-name">{session.name}</span>
                      <span className="m-conn-detail">{session.config.username}@{session.config.host}:{session.config.port}</span>
                    </span>
                    <ChevronRight size={18} className="m-chevron" />
                  </button>
                  <button
                    className="m-conn-icon danger"
                    aria-label={`Disconnect ${session.name}`}
                    onClick={() => void disconnect(session.id)}
                  >
                    <Power size={18} />
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}

        <section className="m-section">
          <div className="m-section-head">
            <h2 className="m-section-title">Saved connections</h2>
            <span className="m-section-count">{history.length}</span>
          </div>
          {sortedHistory.length === 0 ? (
            <div className="m-empty">
              <div className="m-empty-icon"><Server size={26} /></div>
              <h3>No saved connections</h3>
              <p>Add your first SSH server to get started.</p>
              <button className="m-btn m-btn-primary" onClick={() => openForm()}>
                <Plus size={16} /> New Connection
              </button>
            </div>
          ) : (
            <div className="m-card-list">
              {sortedHistory.map(saved => {
                const idKey = keyOf(saved);
                const isBusy = busySavedId === idKey;
                return (
                  <div key={idKey} className="m-conn-row">
                    <button className="m-conn-main" onClick={() => void tapSaved(saved)} disabled={!!busySavedId}>
                      <span className="m-conn-avatar"><Server size={18} /></span>
                      <span className="m-conn-text">
                        <span className="m-conn-name">{saved.name}</span>
                        <span className="m-conn-detail">{saved.username}@{saved.host}:{saved.port}</span>
                      </span>
                      {isBusy
                        ? <span className="m-inline-spinner" />
                        : saved.authType === "key" && <KeyRound size={14} className="m-conn-badge" />}
                      <ChevronRight size={18} className="m-chevron" />
                    </button>
                    <button
                      className="m-conn-icon"
                      aria-label={`Edit ${saved.name}`}
                      disabled={!!busySavedId}
                      onClick={() => openForm(saved)}
                    >
                      <Pencil size={17} />
                    </button>
                    <button
                      className="m-conn-icon danger"
                      aria-label={`Delete ${saved.name}`}
                      disabled={!!busySavedId}
                      onClick={() => void deleteSaved(saved)}
                    >
                      <Trash2 size={17} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {formOpen && (
        <div className="m-form-screen" role="dialog" aria-modal="true" aria-label={editing ? "Edit connection" : "New connection"}>
          <header className="m-form-head">
            <button className="m-form-cancel" onClick={closeForm} disabled={busy}>
              <X size={18} /> Cancel
            </button>
            <h2>{editing ? "Edit Connection" : "New Connection"}</h2>
            <button className="m-form-connect" onClick={() => void submit()} disabled={busy}>
              {busy ? "Connecting…" : "Connect"}
            </button>
          </header>
          <div className="m-form-body">
            <div className="m-form-brand">
              <span className="m-form-brand-icon"><Wifi size={20} /></span>
              <div>
                <div className="m-form-brand-title">{form.host ? `${form.username || "user"}@${normalizeHost(form.host)}` : "SSH connection"}</div>
                <div className="m-form-brand-sub">SSH &amp; SFTP · iPhone</div>
              </div>
            </div>

            <label className="m-field">
              <span>Nickname</span>
              <input
                value={form.name}
                placeholder="My server"
                autoCapitalize="off"
                autoCorrect="off"
                onChange={e => update("name", e.target.value)}
              />
            </label>

            <div className="m-field-row">
              <label className="m-field m-grow">
                <span>Host</span>
                <input
                  value={form.host}
                  placeholder="example.com or 192.168.1.10"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  inputMode="url"
                  onChange={e => update("host", e.target.value)}
                />
              </label>
              <label className="m-field m-port">
                <span>Port</span>
                <input
                  value={portText}
                  inputMode="numeric"
                  pattern="[0-9]*"
                  onChange={e => setPortText(e.target.value.replace(/[^0-9]/g, ""))}
                />
              </label>
            </div>

            <label className="m-field">
              <span>Username</span>
              <input
                value={form.username}
                placeholder="root"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                onChange={e => update("username", e.target.value)}
              />
            </label>

            <div className="m-field">
              <span>Authentication</span>
              <div className="m-seg">
                <button
                  type="button"
                  className={`m-seg-btn${form.authType === "password" ? " active" : ""}`}
                  onClick={() => update("authType", "password")}
                >Password</button>
                <button
                  type="button"
                  className={`m-seg-btn${form.authType === "key" ? " active" : ""}`}
                  onClick={() => update("authType", "key")}
                >Private key</button>
              </div>
            </div>

            {form.authType === "key" ? (
              <>
                <div className="m-field">
                  <span>Private key file</span>
                  <div className="m-key-row">
                    <input
                      value={form.keyPath}
                      placeholder="Choose or paste a key path"
                      autoCapitalize="off"
                      autoCorrect="off"
                      spellCheck={false}
                      onChange={e => update("keyPath", e.target.value)}
                    />
                    <button type="button" className="m-btn m-btn-ghost m-btn-sm" onClick={() => void pickKey()}>
                      <FolderOpen size={16} /> Choose
                    </button>
                  </div>
                  {form.keyPath && <span className="m-field-hint">Selected: {pathBaseName(form.keyPath)}</span>}
                </div>
                <label className="m-field">
                  <span>Key passphrase (optional)</span>
                  <div className="m-input-wrap">
                    <input
                      type={showPassword ? "text" : "password"}
                      value={form.password}
                      autoCapitalize="off"
                      autoCorrect="off"
                      autoComplete="off"
                      onChange={e => update("password", e.target.value)}
                    />
                    <button type="button" className="m-input-eye" onClick={() => setShowPassword(v => !v)} aria-label={showPassword ? "Hide passphrase" : "Show passphrase"}>
                      {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                    </button>
                  </div>
                </label>
              </>
            ) : (
              <label className="m-field">
                <span>Password</span>
                <div className="m-input-wrap">
                  <input
                    type={showPassword ? "text" : "password"}
                    value={form.password}
                    autoCapitalize="off"
                    autoCorrect="off"
                    autoComplete="off"
                    onChange={e => update("password", e.target.value)}
                    onKeyDown={e => { if (e.key === "Enter") void submit(); }}
                  />
                  <button type="button" className="m-input-eye" onClick={() => setShowPassword(v => !v)} aria-label={showPassword ? "Hide password" : "Show password"}>
                    {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                  </button>
                </div>
              </label>
            )}

            {editing?.hasKeychainSecret && (
              <p className="m-field-hint">
                Leave the {form.authType === "key" ? "passphrase" : "password"} blank to keep the saved Keychain {form.authType === "key" ? "passphrase" : "password"}.
              </p>
            )}
            <p className="m-field-hint">Passwords are stored in the iOS Keychain. Host keys are pinned after you confirm their fingerprint.</p>

            {error && <div className="m-error m-form-error">{error}</div>}

            <button className="m-btn m-btn-primary m-btn-block m-btn-lg" onClick={() => void submit()} disabled={busy}>
              {busy ? <><span className="m-inline-spinner" /> Connecting…</> : <><Wifi size={18} /> Connect</>}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
