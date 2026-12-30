import { createId, normalizeHost, parseQuickConnection, validateConnection } from "../logic";
import { canReuseSecret } from "../savedConnections";
import { useState, useEffect, useRef, useMemo } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import { ChevronDown, ChevronRight, Folder, HardDrive, Pencil, Plus, Star, X } from "lucide-react";
import type { SavedConnection, SessionConfig } from "../types";
import { Modal } from "../ui/spring";
import SFSymbol from "./SFSymbol";

interface Props {
  show: boolean;
  title: string;
  history: SavedConnection[];
  onConnect: (config: SessionConfig) => Promise<void>;
  onReconnect: (saved: SavedConnection) => void;
  onUpdateConnection?: (old: SavedConnection, updated: SavedConnection, newPassword?: string) => Promise<void>;
  onDeleteConnection?: (saved: SavedConnection) => void;
  onReorder?: (ordered: SavedConnection[]) => void;
  onLocal: () => void;
  onClose: () => void;
  allowLocal?: boolean;
}

const GROUP_NONE = "Ungrouped";
const groupOf = (s: SavedConnection) => s.group?.trim() || GROUP_NONE;

function SessionRow({ s, onDouble, onEdit, onDelete, onToggleFav, draggable, onDragStart, onDrop }: {
  s: SavedConnection;
  onDouble: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onToggleFav: () => void;
  draggable: boolean;
  onDragStart: () => void;
  onDrop: () => void;
}) {
  return (
    <div
      className="cp-history-item"
      draggable={draggable}
      onDragStart={e => { e.stopPropagation(); onDragStart(); }}
      onDragOver={e => e.preventDefault()}
      onDrop={e => { e.preventDefault(); e.stopPropagation(); onDrop(); }}
      role="button" tabIndex={0}
      onKeyDown={e => { if (e.target === e.currentTarget && e.key === "Enter") onDouble(); }}
      onDoubleClick={onDouble}
      title="Double-click to connect · drag to reorder"
    >
      <button
        className={`cp-fav${s.favorite ? " on" : ""}`}
        onClick={e => { e.stopPropagation(); onToggleFav(); }}
        title={s.favorite ? "Remove from favorites" : "Add to favorites"}
        aria-label={s.favorite ? `Remove ${s.name} from favorites` : `Add ${s.name} to favorites`}
      >
        <SFSymbol name={s.favorite ? "star.fill" : "star"} size={12} fallback={<Star size={12} fill={s.favorite ? "currentColor" : "none"} />} />
      </button>
      <SFSymbol name="folder" size={15} className="ico ico-d" fallback={<Folder className="ico ico-d" size={15} />} />
      <span className="cp-h-name">{s.name}</span>
      <span className="cp-h-detail">{s.username}@{s.host}:{s.port}</span>
      <button className="cp-history-edit" onClick={e => { e.stopPropagation(); onEdit(); }} title="Edit connection" aria-label={`Edit ${s.name}`}><SFSymbol name="pencil" size={12} fallback={<Pencil size={12} />} /></button>
      <button className="cp-history-del" onClick={e => { e.stopPropagation(); onDelete(); }} title="Delete connection" aria-label={`Delete ${s.name}`}><SFSymbol name="xmark" size={12} fallback={<X size={12} />} /></button>
    </div>
  );
}

export default function ConnectionPickerModal({ show, title, history, onConnect, onReconnect, onUpdateConnection, onDeleteConnection, onReorder, onLocal, onClose, allowLocal = true }: Props) {
  const [showForm, setShowForm] = useState(false);
  const [editingConn, setEditingConn] = useState<SavedConnection | null>(null);
  const [nickname, setNickname] = useState("");
  const [host, setHost] = useState("");
  const [port, setPort] = useState(22);
  const [user, setUser] = useState("");
  const [pass, setPass] = useState("");
  const [auth, setAuth] = useState<"password" | "key" | "agent">("password");
  const [key, setKey] = useState("");
  const [group, setGroup] = useState("");
  const [favorite, setFavorite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [quick, setQuick] = useState("");
  const [search, setSearch] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [dragKey, setDragKey] = useState<string | null>(null);
  const prevShowRef = useRef(show);
  const keyOf = (s: SavedConnection) => {
    const index = history.indexOf(s);
    return `${index}:${s.username}@${s.host}:${s.port}`;
  };

  useEffect(() => {
    if (show && !prevShowRef.current) {
      setShowForm(false);
      setEditingConn(null);
      setPass(""); setKey(""); setAuth("password");
      setErr("");
      setBusy(false);
      setQuick(""); setSearch("");
      setDragKey(null);
    }
    prevShowRef.current = show;
  }, [show]);

  const filteredHistory = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    return history.filter(s => [s.name, s.host, s.username, groupOf(s)].some(value => value.toLocaleLowerCase().includes(query)));
  }, [history, search]);
  const favorites = useMemo(() => filteredHistory.filter(s => s.favorite), [filteredHistory]);
  const recent = useMemo(() =>
    [...filteredHistory].sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0)).slice(0, 5),
  [filteredHistory]);

  const groups = useMemo(() => {
    const map = new Map<string, SavedConnection[]>();
    for (const s of filteredHistory) {
      const g = groupOf(s);
      if (!map.has(g)) map.set(g, []);
      map.get(g)!.push(s);
    }
    for (const arr of map.values()) {
      arr.sort((a, b) => (a.order ?? 999) - (b.order ?? 999) || a.name.localeCompare(b.name));
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [filteredHistory]);

  const startEdit = (s: SavedConnection) => {
    setEditingConn(s);
    setNickname(s.name);
    setHost(s.host);
    setPort(s.port);
    setUser(s.username);
    setAuth(s.authType as "password" | "key" | "agent");
    setPass("");
    setKey(s.keyPath || "");
    setGroup(s.group || "");
    setFavorite(!!s.favorite);
    setErr("");
    setShowForm(false);
  };

  const resetForm = () => {
    setAuth("password");
    setEditingConn(null);
    setNickname(""); setHost(""); setPort(22); setUser("");
    setPass(""); setKey(""); setGroup(""); setFavorite(false); setErr("");
  };

  const saveEdit = async () => {
    if (!editingConn || busy) return;
    const problem = validateConnection(host, user, port, auth, key);
    if (problem || !nickname.trim()) { setErr(problem || "Nickname is required"); return; }
    setBusy(true); setErr("");
    const updated: SavedConnection = {
      ...editingConn,
      name: nickname.trim(),
      host: normalizeHost(host),
      port,
      username: user.trim(),
      authType: auth,
      keyPath: auth === "key" ? key.trim() : undefined,
      group: group.trim() || undefined,
      favorite,
    };
    try {
      await onUpdateConnection?.(editingConn, updated, auth !== "agent" && pass ? pass : undefined);
      resetForm();
    } catch (e) { setErr(String(e)); }
    finally { setBusy(false); }
  };

  const doConnect = async () => {
    if (busy) return;
    const problem = validateConnection(host, user, port, auth, key);
    if (problem) { setErr(problem); return; }
    setBusy(true); setErr("");
    const id = createId();
    const normalizedHost = normalizeHost(host);
    const normalizedUser = user.trim();
    const cfg: SessionConfig = {
      id, name: nickname.trim() || `${normalizedUser}@${normalizedHost}:${port}`, host: normalizedHost, port, username: normalizedUser,
      authType: auth,
      password: auth !== "agent" ? pass : undefined,
      keyPath: auth === "key" ? key.trim() : undefined,
      group: group.trim() || undefined,
    };
    try {
      await onConnect(cfg);
      onClose();
    } catch (e) { setErr(String(e)); }
    setBusy(false);
  };

  const useQuickConnect = () => {
    try {
      const parsed = parseQuickConnection(quick);
      resetForm();
      setUser(parsed.user); setHost(parsed.host); setPort(parsed.port);
      setNickname(`${parsed.user}@${parsed.host}`); setErr(""); setQuick("");
      setShowForm(true);
    } catch (e) { setErr(String(e)); }
  };

  const toggleFav = (s: SavedConnection) => {
    onUpdateConnection?.(s, { ...s, favorite: !s.favorite }).catch(e => setErr(String(e)));
  };

  const toggleGroup = (g: string) => {
    setCollapsed(prev => {
      const next = new Set(prev);
      if (next.has(g)) next.delete(g);
      else next.add(g);
      return next;
    });
  };

  const handleDrop = (groupName: string, target: SavedConnection) => {
    if (!dragKey) return;
    const src = history.find(s => keyOf(s) === dragKey);
    if (!src) { setDragKey(null); return; }
    const list = [...(groups.find(([g]) => g === groupName)?.[1] ?? [])];
    const srcIdx = list.findIndex(s => s === src);
    const tgtIdx = list.findIndex(s => s === target);
    if (srcIdx < 0 || tgtIdx < 0 || srcIdx === tgtIdx) { setDragKey(null); return; }
    const [moved] = list.splice(srcIdx, 1);
    list.splice(tgtIdx, 0, moved);
    const orderMap = new Map(list.map((s, i) => [s, i]));
    const next = history.map(s => orderMap.has(s) ? { ...s, order: orderMap.get(s) } : s);
    onReorder?.(next);
    setDragKey(null);
  };

  const openNewForm = () => {
    resetForm();
    setShowForm(true);
  };

  const canKeepSecret = canReuseSecret(editingConn, {
    username: user.trim(), host: normalizeHost(host), port, authType: auth, keyPath: key.trim(),
  });
  const switchAuth = (value: string) => {
    setAuth(value as SessionConfig["authType"]);
    setPass("");
  };

  return (
    <Modal show={show} onClose={busy ? undefined : onClose} className="conn-picker-modal">
      <div className="settings-header">
        <h3>{title}</h3>
        <button className="settings-close" disabled={busy} onClick={onClose} aria-label="Close"><X size={15} /></button>
      </div>

      <div className="cp-body">
        {err && !showForm && !editingConn && <div role="alert" className="error">{err}</div>}
          {/* Editing form — shown instead of everything else when editing */}
          {editingConn ? (
            <div className="cp-section">
              <div className="cp-section-title">Edit Connection</div>
              <div className="fg"><label>Nickname</label><input value={nickname} onChange={e => setNickname(e.target.value)} placeholder="My Server" /></div>
              <div className="fg"><label>Host</label><input value={host} onChange={e => setHost(e.target.value)} placeholder="example.com" /></div>
              <div className="fr">
                <div className="fg"><label>Port</label><input type="number" min={1} max={65535} value={port} onChange={e => setPort(Number(e.target.value))} /></div>
                <div className="fg"><label>Username</label><input value={user} onChange={e => setUser(e.target.value)} placeholder="root" /></div>
              </div>
              <div className="fr">
                <div className="fg"><label>Group</label><input value={group} onChange={e => setGroup(e.target.value)} placeholder="Production / Staging / Project" /></div>
                <div className="fg"><label>Favorite</label>
                  <select value={favorite ? "1" : "0"} onChange={e => setFavorite(e.target.value === "1")}>
                    <option value="0">No</option>
                    <option value="1">Yes</option>
                  </select>
                </div>
              </div>
              <div className="fg"><label>Auth</label>
                <select value={auth} onChange={e => switchAuth(e.target.value)}>
                  <option value="password">Password</option>
                  <option value="key">Key</option>
                  <option value="agent">Agent</option>
                </select>
              </div>
              {auth !== "agent" && <div className="fg"><label>{auth === "key" ? "Key passphrase" : "Password"}{canKeepSecret ? " (blank keeps existing)" : ""}</label><input type="password" value={pass} onChange={e => setPass(e.target.value)} placeholder={auth === "key" ? "Optional passphrase" : "New password"} /></div>}
              {auth === "key" && <div className="fg"><label>Key Path</label><input value={key} onChange={e => setKey(e.target.value)} placeholder="/path/to/id_rsa" /></div>}
              {err && <div className="error">{err}</div>}
              <div className="cp-form-actions">
                <button className="btn btn-sm btn-ghost" onClick={() => { resetForm(); setEditingConn(null); }}>Cancel</button>
                <button className="btn" onClick={saveEdit} disabled={busy}>{busy ? "Saving…" : "Save"}</button>
              </div>
            </div>
          ) : (
            <>
              {/* Quick connect */}
              <div className="cp-section">
                <div className="cp-section-title">Quick Connect</div>
                <div style={{ display: "flex", gap: 6 }}>
                  <input value={quick} onChange={e => setQuick(e.target.value)} placeholder="user@host:port"
                    onKeyDown={e => { if (e.key === "Enter") useQuickConnect(); }} />
                  <button className="btn btn-sm" onClick={useQuickConnect} disabled={!quick.trim()}>Use</button>
                </div>
              </div>

              <div className="cp-section">
                <input type="search" aria-label="Search saved connections" placeholder="Search name, host, user or group…" value={search} onChange={e => setSearch(e.target.value)} />
              </div>

              {/* Favorites */}
              {favorites.length > 0 && (
                <div className="cp-section">
                  <div className="cp-section-title">Favorites</div>
                  <div className="cp-history-list">
                    {favorites.map(s => (
                      <SessionRow key={keyOf(s)} s={s}
                        onDouble={() => { onReconnect(s); onClose(); }}
                        onEdit={() => startEdit(s)}
                        onDelete={() => { ask(`Delete "${s.name}"?`, { title: "Weterm", kind: "warning" }).then(ok => { if (ok) onDeleteConnection?.(s); }); }}
                        onToggleFav={() => toggleFav(s)}
                        draggable={false}
                        onDragStart={() => {}}
                        onDrop={() => {}}
                      />
                    ))}
                  </div>
                </div>
              )}

              {/* Session tree grouped by folder */}
              <div className="cp-section">
                <div className="cp-section-title">Sessions</div>
                {groups.length === 0 ? (
                  <div className="cp-empty">{search.trim() ? "No matching connections" : "No saved connections"}</div>
                ) : (
                  <div className="cp-tree">
                    {groups.map(([g, items]) => (
                      <div key={g} className="cp-group">
                        <div className="cp-group-head" onClick={() => toggleGroup(g)}>
                          {collapsed.has(g) ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                          <Folder className="ico ico-d" size={13} />
                          <span className="cp-group-name">{g}</span>
                          <span className="cp-group-count">{items.length}</span>
                        </div>
                        {(search.trim() || !collapsed.has(g)) && (
                          <div className="cp-group-list">
                            {items.map(s => (
                              <SessionRow key={keyOf(s)} s={s}
                                onDouble={() => { onReconnect(s); onClose(); }}
                                onEdit={() => startEdit(s)}
                                onDelete={() => { ask(`Delete "${s.name}"?`, { title: "Weterm", kind: "warning" }).then(ok => { if (ok) onDeleteConnection?.(s); }); }}
                                onToggleFav={() => toggleFav(s)}
                                draggable={!search.trim()}
                                onDragStart={() => setDragKey(keyOf(s))}
                                onDrop={() => handleDrop(g, s)}
                              />
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Recent */}
              {recent.length > 0 && (
                <div className="cp-section">
                  <div className="cp-section-title">Recent</div>
                  <div className="cp-history-list">
                    {recent.map(s => (
                      <SessionRow key={keyOf(s)} s={s}
                        onDouble={() => { onReconnect(s); onClose(); }}
                        onEdit={() => startEdit(s)}
                        onDelete={() => { ask(`Delete "${s.name}"?`, { title: "Weterm", kind: "warning" }).then(ok => { if (ok) onDeleteConnection?.(s); }); }}
                        onToggleFav={() => toggleFav(s)}
                        draggable={false}
                        onDragStart={() => {}}
                        onDrop={() => {}}
                      />
                    ))}
                  </div>
                </div>
              )}

              {/* New connection section */}
              <div className="cp-section">
                {!showForm ? (
                  <button className="cp-new-btn" onClick={openNewForm}>
                    <Plus size={15} /> New Connection
                  </button>
                ) : (
                  <>
                    <div className="cp-section-title">New Connection</div>
                    <div className="fg"><label>Nickname (optional)</label><input value={nickname} onChange={e => setNickname(e.target.value)} placeholder="e.g. My Server" /></div>
                    <div className="fg"><label>Host</label><input value={host} onChange={e => setHost(e.target.value)} placeholder="example.com" /></div>
                    <div className="fr">
                      <div className="fg"><label>Port</label><input type="number" min={1} max={65535} value={port} onChange={e => setPort(Number(e.target.value))} /></div>
                      <div className="fg"><label>Username</label><input value={user} onChange={e => setUser(e.target.value)} placeholder="root" /></div>
                    </div>
                    <div className="fg"><label>Group (optional)</label><input value={group} onChange={e => setGroup(e.target.value)} placeholder="Production / Staging / Project" /></div>
                    <div className="fg"><label>Auth</label>
                      <select value={auth} onChange={e => switchAuth(e.target.value)}>
                        <option value="password">Password</option>
                        <option value="key">Key</option>
                        <option value="agent">Agent</option>
                      </select>
                    </div>
                    {auth !== "agent" && <div className="fg"><label>{auth === "key" ? "Key passphrase (optional)" : "Password"}</label><input type="password" value={pass} onChange={e => setPass(e.target.value)} /></div>}
                    {auth === "key" && <div className="fg"><label>Key Path</label><input value={key} onChange={e => setKey(e.target.value)} placeholder="/path/to/id_rsa" /></div>}
                    {err && <div className="error">{err}</div>}
                    <div className="cp-form-actions">
                      <button className="btn btn-sm btn-ghost" onClick={() => { setShowForm(false); resetForm(); }}>Cancel</button>
                      <button className="btn" onClick={doConnect} disabled={busy}>{busy ? "Connecting..." : "Connect"}</button>
                    </div>
                  </>
                )}
              </div>

              {/* Local option — only for bottom panel */}
              {allowLocal && (
                <div className="cp-section">
                  <button className="cp-local-btn" onClick={() => { onLocal(); onClose(); }}>
                    <HardDrive size={15} /> Browse Local Files
                  </button>
                </div>
              )}
            </>
          )}
      </div>
    </Modal>
  );
}
