import { createId, normalizeHost, parseQuickConnection, validateConnection } from "../logic";
import { useState, useEffect } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import { version } from "../../package.json";
import { isMacLike } from "../platform";
import { Copy, Folder, Info, Mail, Plus, Radio, RotateCw, Settings, X } from "lucide-react";
import type { SessionConfig, SavedConnection } from "../types";
import MultiExecPanel from "./MultiExecPanel";
import { clampMenuPoint, Modal, SpringSurface, useLast } from "../ui/spring";
import SFSymbol from "./SFSymbol";

interface Props {
  sessions: SessionConfig[];
  tabNumbers: Record<string, number>;
  activeId: string | null;
  prefillConn: SavedConnection | null;
  history: SavedConnection[];
  onConnect: (c: SessionConfig) => Promise<unknown>;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onOpenSettings: () => void;
  onDismissPrefill: () => void;
  onReconnect?: (id: string) => void;
  onReconnectSaved?: (s: SavedConnection) => void;
  onCloneTab?: (id: string) => void;
  onDeleteConnection?: (s: SavedConnection) => void;
  onMultiExec?: (targets: SessionConfig[], command: string) => Promise<void>;
}

export default function TopBar({ sessions, tabNumbers, activeId, prefillConn, history, onConnect, onSelect, onClose, onOpenSettings, onDismissPrefill, onReconnect, onReconnectSaved, onCloneTab, onDeleteConnection, onMultiExec }: Props) {
  const [show, setShow] = useState(false);
  const [showMultiExec, setShowMultiExec] = useState(false);
  const [brandMenu, setBrandMenu] = useState(false);
  const [showAbout, setShowAbout] = useState(false);
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; sessionId: string } | null>(null);
  const [quick, setQuick] = useState("");
  const [host, setHost] = useState("");
  const [port, setPort] = useState(22);
  const [user, setUser] = useState("");
  const [nickname, setNickname] = useState("");
  const [pass, setPass] = useState("");
  const [auth, setAuth] = useState<"password"|"key"|"agent">("password");
  const [key, setKey] = useState("");
  const [group, setGroup] = useState("");
  const [favorite, setFavorite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const lastTabMenu = useLast(tabMenu);

  const resetForm = () => {
    setQuick(""); setHost(""); setPort(22); setUser(""); setNickname("");
    setPass(""); setAuth("password"); setKey(""); setGroup(""); setFavorite(false); setErr("");
  };

  // Close brand menu on outside click
  useEffect(() => {
    if (!brandMenu) return;
    const close = () => setBrandMenu(false);
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    document.addEventListener("click", close);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("click", close); document.removeEventListener("keydown", onKey); };
  }, [brandMenu]);

  // Close tab context menu on outside click
  useEffect(() => {
    if (!tabMenu) return;
    const close = () => setTabMenu(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    document.addEventListener("click", close);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("click", close); document.removeEventListener("keydown", onKey); };
  }, [tabMenu]);

  // When prefillConn is set (from history click), populate form and show modal
  useEffect(() => {
    if (prefillConn) {
      setQuick("");
      setHost(prefillConn.host);
      setPort(prefillConn.port);
      setUser(prefillConn.username);
      setNickname(prefillConn.name && prefillConn.name !== `${prefillConn.username}@${prefillConn.host}:${prefillConn.port}` ? prefillConn.name : "");
      setAuth((prefillConn.authType as any) || "password");
      setPass("");
      setKey(prefillConn.keyPath || "");
      setGroup(prefillConn.group || "");
      setFavorite(!!prefillConn.favorite);
      setErr("");
      setShow(true);
    }
  }, [prefillConn]);

  const connect = async () => {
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
      favorite,
    };
    try {
      await onConnect(cfg);
      setShow(false);
      resetForm();
    } catch (e) { setErr(String(e)); }
    setBusy(false);
  };

  const close = () => {
    if (busy) return;
    setShow(false);
    resetForm();
    onDismissPrefill();
  };

  const useQuickConnect = () => {
    try {
      const parsed = parseQuickConnection(quick);
      resetForm();
      setUser(parsed.user); setHost(parsed.host); setPort(parsed.port);
      setNickname(`${parsed.user}@${parsed.host}`); setErr(""); setQuick("");
    } catch (e) { setErr(String(e)); }
  };

  return (
    <div className="topbar">
      <div className="topbar-brand" role="button" tabIndex={0} aria-label="Weterm menu" onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setBrandMenu(v => !v); } }} onClick={e => { e.stopPropagation(); setBrandMenu(!brandMenu); }}>
        <img src="/weterm-blink.gif" alt="" style={{width:18,height:18,flexShrink:0}} />
        <span className="topbar-brand-text">Weterm</span>
        <SpringSurface show={brandMenu} className="brand-menu">
          <div className="brand-menu-item" onClick={() => { onOpenSettings(); setBrandMenu(false); }}>
            <Settings size={14} /> Settings
          </div>
          <div className="brand-menu-item" onClick={() => { window.location.href = "mailto:weterm@foxmail.com?subject=Weterm%20Feedback"; setBrandMenu(false); }} title="Send feedback via email">
            <Mail size={14} /> Feedback <span style={{color: "var(--fg3)", fontSize: "var(--fs-xs)"}}>weterm@foxmail.com</span>
          </div>
          <div className="brand-menu-item" onClick={() => { setBrandMenu(false); setShowAbout(true); }} title="About Weterm">
            <Info size={14} /> About Weterm
          </div>
          <div className="brand-menu-sep" />
          <div className="brand-menu-item muted">Weterm v{version} - Neilos</div>
        </SpringSurface>
      </div>
      <div className="topbar-tabs" role="tablist" aria-label="SSH sessions">
        {sessions.map(s => (
          <div key={s.id} className={`topbar-tab ${activeId === s.id ? "active" : ""}`} role="tab" aria-selected={activeId === s.id} tabIndex={0} onKeyDown={e => { if (e.key === "Enter") onSelect(s.id); }}
            onClick={() => onSelect(s.id)}
            onContextMenu={e => { e.preventDefault(); const p = clampMenuPoint(e.clientX, e.clientY); setTabMenu({ x: p.x, y: p.y, sessionId: s.id }); }}>
            <span className="dot" /><span>#{tabNumbers[s.id] ?? "?"} {s.name}</span>
            <button aria-label={`Close ${s.name}`} title={`Close ${s.name}`} className="tab-close" onClick={e => { e.stopPropagation(); onClose(s.id); }}><SFSymbol name="xmark" size={10} fallback={<X size={10} />} /></button>
          </div>
        ))}
      </div>
      <button className="topbar-add" onClick={() => { if (show) close(); else { resetForm(); setShow(true); } }} aria-label={show ? "Close connection form" : "New connection"} title={show ? "Close connection form" : "New connection"}>
        {show
          ? <SFSymbol name="xmark" size={15} fallback={<X size={15} />} />
          : <SFSymbol name="plus" size={15} fallback={<Plus size={15} />} />}
      </button>
      {onMultiExec && sessions.length > 0 && (
        <button className="topbar-multiexec" onClick={() => setShowMultiExec(true)} title="MultiExec — send one command to many sessions" aria-label="Open MultiExec">
          <Radio size={15} />
        </button>
      )}
      <Modal show={show} onClose={busy ? undefined : close} maxWidth={420}>
        <h3>New Connection</h3>

        {/* ── Quick connect: user@host:port ── */}
        <div className="fg">
          <label>Quick connect <span style={{ color: "var(--fg3)", fontWeight: "var(--fw-body)" }}>user@host:port</span></label>
          <div style={{ display: "flex", gap: 6 }}>
            <input value={quick} onChange={e => setQuick(e.target.value)} placeholder="root@example.com:22"
              onKeyDown={e => { if (e.key === "Enter") useQuickConnect(); }} />
            <button className="btn btn-sm" onClick={useQuickConnect} disabled={!quick.trim()}>Use</button>
          </div>
        </div>

        {/* ── Saved connections (history) ── */}
        {history.length > 0 && (
          <div className="cp-section" style={{ marginBottom: 12 }}>
            <div className="cp-section-title">History</div>
            <div className="cp-history-list" style={{ maxHeight: 160, overflowY: "auto" }}>
              {history.map((s, i) => (
                <div key={i} className="cp-history-item"
                  onDoubleClick={() => { onReconnectSaved?.(s); setShow(false); close(); }}
                  title="Double-click to connect">
                  <Folder className="ico ico-d" size={15} />
                  <span className="cp-h-name">{s.name}</span>
                  <span className="cp-h-detail">{s.username}@{s.host}:{s.port}</span>
                  <button className="cp-history-del" onClick={e => { e.stopPropagation(); ask(`Delete "${s.name}"?`, { title: "Weterm", kind: "warning" }).then(ok => { if (ok) onDeleteConnection?.(s); }); }} title="Delete connection" aria-label={`Delete ${s.name}`}><X size={12} /></button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* ── New connection form ── */}
        <div className="fg"><label>Nickname <span style={{color: "var(--fg3)", fontWeight: "var(--fw-body)"}}>(optional)</span></label><input value={nickname} onChange={e => setNickname(e.target.value)} placeholder="My Server" /></div>
        <div className="fg"><label>Host</label><input value={host} onChange={e => setHost(e.target.value)} placeholder="example.com" /></div>
        <div className="fr">
          <div className="fg"><label>Port</label><input type="number" min={1} max={65535} value={port} onChange={e => setPort(Number(e.target.value))} /></div>
          <div className="fg"><label>Username</label><input value={user} onChange={e => setUser(e.target.value)} placeholder="root" /></div>
        </div>
        <div className="fr">
          <div className="fg"><label>Group <span style={{color: "var(--fg3)", fontWeight: "var(--fw-body)"}}>(optional)</span></label><input value={group} onChange={e => setGroup(e.target.value)} placeholder="Production / Staging / Project" /></div>
          <div className="fg"><label>Favorite</label>
            <select value={favorite ? "1" : "0"} onChange={e => setFavorite(e.target.value === "1")}>
              <option value="0">No</option>
              <option value="1">Yes</option>
            </select>
          </div>
        </div>
        <div className="fg"><label>Auth</label>
          <select value={auth} onChange={e => { setAuth(e.target.value as SessionConfig["authType"]); setPass(""); }}>
            <option value="password">Password</option>
            <option value="key">Key</option>
            <option value="agent">Agent</option>
          </select>
        </div>
        {auth !== "agent" && <div className="fg"><label>{auth === "key" ? "Key passphrase (optional)" : "Password"}</label><input type="password" value={pass} onChange={e => setPass(e.target.value)} /></div>}
        {auth === "key" && <div className="fg"><label>Key Path</label><input value={key} onChange={e => setKey(e.target.value)} placeholder="/path/to/id_rsa" /></div>}
        {err && <div className="error">{err}</div>}
        <button className="btn btn-block" onClick={connect} disabled={busy}>{busy ? "Connecting..." : "Connect"}</button>
      </Modal>

      {/* Tab right-click context menu */}
      <SpringSurface show={!!tabMenu} className="context-menu" style={{ left: lastTabMenu?.x ?? 0, top: lastTabMenu?.y ?? 0 }}>
        {(() => {
          const menu = lastTabMenu;
          const s = menu ? sessions.find(x => x.id === menu.sessionId) : undefined;
          if (!menu || !s) return null;
          return (
            <>
              <div className="cm-item" onClick={() => { onCloneTab?.(menu.sessionId); setTabMenu(null); }}>
                <span className="cm-icon"><Copy size={14} /></span>Clone Tab
              </div>
              <div className="cm-item" onClick={() => { onReconnect?.(menu.sessionId); setTabMenu(null); }}>
                <span className="cm-icon"><RotateCw size={14} /></span>Reconnect
              </div>
            </>
          );
        })()}
      </SpringSurface>

      {/* About modal */}
      <Modal show={showAbout} onClose={() => setShowAbout(false)} className="about-modal">
        <div style={{ textAlign: "center" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 8, marginBottom: 12 }}>
            <img src="/weterm-blink.gif" alt="" style={{ width: 36, height: 36, borderRadius: 9 }} />
            <h3 style={{ margin: 0 }}>Weterm</h3>
          </div>
          <p style={{ color: "var(--fg2)", fontSize: "var(--fs-lg)", margin: "4px 0" }}>Version {version}</p>
          <p style={{ color: "var(--ac)", fontSize: "var(--fs-md)", margin: "4px 0", fontWeight: "var(--fw-title)" }}>Neilos</p>
          <p style={{ color: "var(--fg2)", fontSize: "var(--fs-sm)", margin: "10px auto", lineHeight: 1.5 }}>
            SSH terminals and SFTP files in one window.
            {isMacLike() && " Pair your iPhone in Settings → 手机连接 to reach saved SSH addresses through this Mac."}
          </p>
          <div style={{ height: 1, background: "var(--glass-hairline)", margin: "12px 0" }} />
          <p style={{ color: "var(--fg3)", fontSize: "var(--fs-sm)", margin: "4px 0" }}>© 2025 Benz lau</p>
          <p style={{ color: "var(--fg3)", fontSize: "var(--fs-sm)", margin: "4px 0" }}>weterm@foxmail.com</p>
          <div className="about-font">
            <div className="about-font-title">Font Attribution</div>
            <p>{isMacLike()
              ? "Default UI typography uses the macOS system font. MiSans is included as an optional user-selectable font."
              : "Default UI typography uses the Windows system font. MiSans is included as an optional user-selectable font."}</p>
            <p>MiSans is designed and developed by Xiaomi; copyright © Xiaomi. It is used under the MiSans Font Intellectual Property License and is free for global commercial use.</p>
            <p className="about-font-link">https://hyperos.mi.com/font/zh/</p>
          </div>
          <button className="btn btn-sm" style={{ marginTop: 12 }} onClick={() => setShowAbout(false)}>OK</button>
        </div>
      </Modal>

      <MultiExecPanel
        show={showMultiExec}
        sessions={sessions}
        onClose={() => setShowMultiExec(false)}
        onBroadcast={async (targets, command) => { await onMultiExec?.(targets, command); }}
      />
    </div>
  );
}
