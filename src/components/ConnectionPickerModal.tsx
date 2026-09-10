import { useState, useEffect, useRef, useMemo } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import { ChevronDown, ChevronRight, Folder, HardDrive, Pencil, Plus, Star, X } from "lucide-react";
import type { SavedConnection, SessionConfig } from "../types";
import { Modal } from "../ui/spring";

interface Props {
  show: boolean;
  title: string;
  history: SavedConnection[];
  onConnect: (config: SessionConfig) => Promise<void>;
  onReconnect: (saved: SavedConnection) => void;
  onUpdateConnection?: (old: SavedConnection, updated: SavedConnection, newPassword?: string) => void;
  onDeleteConnection?: (saved: SavedConnection) => void;
  onReorder?: (ordered: SavedConnection[]) => void;
  onLocal: () => void;
  onClose: () => void;
  allowLocal?: boolean;
}

const GROUP_NONE = "Ungrouped";
const groupOf = (s: SavedConnection) => s.group?.trim() || GROUP_NONE;
const keyOf = (s: SavedConnection) => `${s.username}@${s.host}:${s.port}`;

function parseQuick(raw: string) {
  const s = raw.trim().replace(/^ssh:\/\//, "");
  const at = s.lastIndexOf("@");
  const userPart = at >= 0 ? s.slice(0, at) : "";
  const hostPort = at >= 0 ? s.slice(at + 1) : s;
  const colon = hostPort.lastIndexOf(":");
  const hasPort = colon >= 0 && /^\d+$/.test(hostPort.slice(colon + 1));
  return {
    user: userPart,
    host: hasPort ? hostPort.slice(0, colon) : hostPort,
    port: hasPort ? parseInt(hostPort.slice(colon + 1), 10) : 22,
  };
}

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
      onDoubleClick={onDouble}
      title="Double-click to connect · drag to reorder"
    >
      <button
        className={`cp-fav${s.favorite ? " on" : ""}`}
        onClick={e => { e.stopPropagation(); onToggleFav(); }}
        title={s.favorite ? "Remove from favorites" : "Add to favorites"}
      >
        <Star size={12} fill={s.favorite ? "currentColor" : "none"} />
      </button>
      <Folder className="ico ico-d" size={15} />
      <span className="cp-h-name">{s.name}</span>
      <span className="cp-h-detail">{s.username}@{s.host}:{s.port}</span>
      <button className="cp-history-edit" onClick={e => { e.stopPropagation(); onEdit(); }} title="Edit connection"><Pencil size={12} /></button>
      <button className="cp-history-del" onClick={e => { e.stopPropagation(); onDelete(); }} title="Delete connection"><X size={12} /></button>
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
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [dragKey, setDragKey] = useState<string | null>(null);
  const prevShowRef = useRef(show);

  useEffect(() => {
    if (show && !prevShowRef.current) {
      setShowForm(false);
      setEditingConn(null);
      setErr("");
      setBusy(false);
      setQuick("");
      setDragKey(null);
    }
    prevShowRef.current = show;
  }, [show]);

  // Close on Escape
  useEffect(() => {
    if (!show) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [show, onClose]);

  const favorites = useMemo(() => history.filter(s => s.favorite), [history]);
  const recent = useMemo(() =>
    [...history].sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0)).slice(0, 5),
  [history]);

  const groups = useMemo(() => {
    const map = new Map<string, SavedConnection[]>();
    for (const s of history) {
      const g = groupOf(s);
      if (!map.has(g)) map.set(g, []);
      map.get(g)!.push(s);
    }
    for (const arr of map.values()) {
      arr.sort((a, b) => (a.order ?? 999) - (b.order ?? 999) || a.name.localeCompare(b.name));
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [history]);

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
    setEditingConn(null);
    setNickname(""); setHost(""); setPort(22); setUser("");
    setPass(""); setKey(""); setGroup(""); setFavorite(false); setErr("");
  };

  const saveEdit = () => {
    if (!editingConn) return;
    if (!nickname.trim() || !host || !user) { setErr("Nickname, host and username required"); return; }
    const updated: SavedConnection = {
      ...editingConn,
      name: nickname.trim(),
      host,
      port,
      username: user,
      authType: auth,
      keyPath: auth === "key" ? key.trim() : undefined,
      hasKeychainSecret: auth === "password" || !!editingConn.hasKeychainSecret,
      group: group.trim() || undefined,
      favorite,
    };
    onUpdateConnection?.(editingConn, updated, auth === "password" && pass ? pass : undefined);
    resetForm();
  };

  const doConnect = async () => {
    if (!host || !user) { setErr("Host and username required"); return; }
    setBusy(true); setErr("");
    const id = crypto.randomUUID();
    const cfg: SessionConfig = {
      id, name: nickname.trim() || `${user}@${host}:${port}`, host, port, username: user,
      authType: auth,
      password: auth === "password" ? pass : undefined,
      keyPath: auth === "key" ? key : undefined,
      group: group.trim() || undefined,
    };
    try {
      await onConnect(cfg);
      onClose();
    } catch (e) { setErr(String(e)); }
    setBusy(false);
  };

  const useQuickConnect = () => {
    const parsed = parseQuick(quick);
    if (!parsed.host || !parsed.user) { setErr("Use user@host:port, e.g. root@example.com:22"); return; }
    setUser(parsed.user);
    setHost(parsed.host);
    setPort(parsed.port);
    setNickname(`${parsed.user}@${parsed.host}`);
    setErr("");
    setQuick("");
    setShowForm(true);
  };

  const toggleFav = (s: SavedConnection) => {
    onUpdateConnection?.(s, { ...s, favorite: !s.favorite });
  };

  const toggleGroup = (g: string) => {
    setCollapsed(prev => {
      const next = new Set(prev);
      if (next.has(g)) next.delete(g);
      else next.add(g);
      return next;
    });
  };

  const handleDrop = (groupName: string, targetKey: string) => {
    if (!dragKey) return;
    const itemMap = new Map(history.map(s => [keyOf(s), s]));
    const src = itemMap.get(dragKey);
    if (!src) return;
    const list = [...(groups.find(([g]) => g === groupName)?.[1] ?? [])];
    const srcIdx = list.findIndex(s => keyOf(s) === dragKey);
    const tgtIdx = list.findIndex(s => keyOf(s) === targetKey);
    if (srcIdx < 0 || tgtIdx < 0 || srcIdx === tgtIdx) return;
    const [moved] = list.splice(srcIdx, 1);
    list.splice(tgtIdx, 0, moved);
    const orderMap = new Map(list.map((s, i) => [keyOf(s), i]));
    const next = history.map(s => orderMap.has(keyOf(s)) ? { ...s, order: orderMap.get(keyOf(s)) } : s);
    onReorder?.(next);
    setDragKey(null);
  };

  const openNewForm = () => {
    resetForm();
    setShowForm(true);
  };

  return (
    <Modal show={show} onClose={onClose} className="conn-picker-modal">
      <div className="settings-header">
        <h3>{title}</h3>
        <button className="settings-close" onClick={onClose} aria-label="Close"><X size={15} /></button>
      </div>

      <div className="cp-body">
          {/* Editing form — shown instead of everything else when editing */}
          {editingConn ? (
            <div className="cp-section">
              <div className="cp-section-title">Edit Connection</div>
              <div className="fg"><label>Nickname</label><input value={nickname} onChange={e => setNickname(e.target.value)} placeholder="My Server" /></div>
              <div className="fg"><label>Host</label><input value={host} onChange={e => setHost(e.target.value)} placeholder="example.com" /></div>
              <div className="fr">
                <div className="fg"><label>Port</label><input type="number" value={port} onChange={e => setPort(Number(e.target.value))} /></div>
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
                <select value={auth} onChange={e => setAuth(e.target.value as any)}>
                  <option value="password">Password</option>
                  <option value="key">Key</option>
                  <option value="agent">Agent</option>
                </select>
              </div>
              {auth === "password" && <div className="fg"><label>Password (leave blank to keep existing)</label><input type="password" value={pass} onChange={e => setPass(e.target.value)} placeholder="New password" /></div>}
              {auth === "key" && <div className="fg"><label>Key Path</label><input value={key} onChange={e => setKey(e.target.value)} placeholder="/path/to/id_rsa" /></div>}
              {err && <div className="error">{err}</div>}
              <div className="cp-form-actions">
                <button className="btn btn-sm btn-ghost" onClick={() => { resetForm(); setEditingConn(null); }}>Cancel</button>
                <button className="btn" onClick={saveEdit}>Save</button>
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
                  <div className="cp-empty">No saved connections</div>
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
                        {!collapsed.has(g) && (
                          <div className="cp-group-list">
                            {items.map(s => (
                              <SessionRow key={keyOf(s)} s={s}
                                onDouble={() => { onReconnect(s); onClose(); }}
                                onEdit={() => startEdit(s)}
                                onDelete={() => { ask(`Delete "${s.name}"?`, { title: "Weterm", kind: "warning" }).then(ok => { if (ok) onDeleteConnection?.(s); }); }}
                                onToggleFav={() => toggleFav(s)}
                                draggable
                                onDragStart={() => setDragKey(keyOf(s))}
                                onDrop={() => handleDrop(g, keyOf(s))}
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
                      <div className="fg"><label>Port</label><input type="number" value={port} onChange={e => setPort(Number(e.target.value))} /></div>
                      <div className="fg"><label>Username</label><input value={user} onChange={e => setUser(e.target.value)} placeholder="root" /></div>
                    </div>
                    <div className="fg"><label>Group (optional)</label><input value={group} onChange={e => setGroup(e.target.value)} placeholder="Production / Staging / Project" /></div>
                    <div className="fg"><label>Auth</label>
                      <select value={auth} onChange={e => setAuth(e.target.value as any)}>
                        <option value="password">Password</option>
                        <option value="key">Key</option>
                        <option value="agent">Agent</option>
                      </select>
                    </div>
                    {auth === "password" && <div className="fg"><label>Password</label><input type="password" value={pass} onChange={e => setPass(e.target.value)} /></div>}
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
