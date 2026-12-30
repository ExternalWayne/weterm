import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ask } from "@tauri-apps/plugin-dialog";
import { Check, Copy, QrCode, Smartphone, Unlink } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { modeHelp, modeNames, pathLabel, qrDisplaySize, type LinkMode, type LinkPath } from "../linkMode";
import LinkModePicker from "./LinkModePicker";

interface HostStatus {
  running: boolean;
  online: boolean;
  connected: boolean;
  peerId: string | null;
  deviceId: string | null;
  count: number;
  mode: LinkMode;
  relays: string[];
  path: LinkPath | null;
  error: string | null;
}

interface Invitation {
  code: string;
  expiresIn: number;
}

export default function DesktopLinkSettings() {
  const [status, setStatus] = useState<HostStatus | null>(null);
  const [code, setCode] = useState("");
  const [qrSize, setQrSize] = useState(240);
  const measureQR = useCallback((svg: SVGSVGElement | null) => {
    if (svg) setQrSize(qrDisplaySize(svg.viewBox.baseVal.width));
  }, []);
  const [mode, setMode] = useState<LinkMode>("smart");
  const [relay, setRelay] = useState("");
  const [seconds, setSeconds] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const expiration = useRef(0);
  const mounted = useRef(false);
  const issuing = useRef(false);
  const generation = useRef(0);

  const acceptStatus = useCallback((next: HostStatus) => {
    setStatus(next);
    if (next.peerId) {
      setMode(next.mode);
      setRelay(next.relays.join("\n"));
    }
    if (next.peerId || !next.running) {
      expiration.current = 0;
      setCode("");
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    let stopped = false;
    let fetching = false;
    const poll = async () => {
      if (fetching || issuing.current) return;
      fetching = true;
      const version = generation.current;
      try {
        const next = await invoke<HostStatus>("desktop_link_status");
        if (!stopped && version === generation.current) acceptStatus(next);
      } catch (e) {
        if (!stopped && version === generation.current) setError(String(e));
      } finally {
        fetching = false;
      }
    };
    void poll();
    const timer = window.setInterval(() => {
      if (expiration.current) {
        const left = Math.ceil((expiration.current - Date.now()) / 1000);
        setSeconds(Math.max(0, left));
        if (left <= 0) setCode("");
      }
      void poll();
    }, 1500);
    return () => {
      stopped = true;
      mounted.current = false;
      window.clearInterval(timer);
      // A late scan cannot disable a completed pairing. The Mac checks that
      // this is still an unclaimed invitation under the pairing lock.
      if (expiration.current || issuing.current) {
        void invoke("desktop_link_control", { action: "cancel" }).catch(() => {});
      }
    };
  }, [acceptStatus]);

  async function run(action: "invite" | "cancel" | "pause" | "resume" | "forget") {
    if (busy) return;
    if (action === "forget" && !await ask("这台手机将无法再通过本机访问 SSH，已有的中转会话也会断开。", {
      title: "解除手机配对？", kind: "warning", okLabel: "解除配对", cancelLabel: "取消",
    }).catch(() => false)) return;
    generation.current++;
    issuing.current = action === "invite";
    setBusy(true);
    setError("");
    setCopied(false);
    try {
      if (action === "invite") {
        const invite = await invoke<Invitation>("desktop_link_invite", {
          mode, relay: mode === "custom" ? relay.trim() : null,
        });
        if (!mounted.current) return;
        expiration.current = Date.now() + invite.expiresIn * 1000;
        setSeconds(invite.expiresIn);
        setCode(invite.code);
        acceptStatus(await invoke<HostStatus>("desktop_link_status"));
      } else {
        acceptStatus(await invoke<HostStatus>("desktop_link_control", { action }));
      }
    } catch (e) {
      setError(String(e));
    } finally {
      issuing.current = false;
      setBusy(false);
    }
  }

  const paired = !!status?.peerId;
  const currentMode = paired && status ? status.mode : mode;
  const state = status?.connected ? pathLabel(status.path, true) : !status?.running ? (paired ? "共享已暂停" : "未配对")
    : !status.online ? "中继离线 · 可尝试直连" : paired ? "等待手机连接" : "等待扫码";
  return (
    <fieldset className="settings-group desktop-link">
      <legend>手机连接</legend>
      <div className="desktop-link-head">
        <Smartphone size={19} aria-hidden />
        <strong>{status ? state : "读取状态中…"}</strong>
        {status && <span>{status.count} 个 SSH 地址</span>}
      </div>
      <p>仅共享已保存的 SSH IP 和端口。请保持 Mac 唤醒并打开 WeTerm。</p>
      {paired ? <>
        <p><b>{modeNames[currentMode]}</b> · 手机编号 {status?.peerId?.slice(0, 12)}</p>
        {status?.relays.map(url => <div className="desktop-link-url" key={url}>{url}</div>)}
        <p>更换模式或中继地址需重新配对。</p>
        <div className="desktop-link-actions">
          <button className="btn btn-sm" disabled={busy} onClick={() => void run(status?.running ? "pause" : "resume")}>
            {status?.running ? "暂停共享" : "恢复共享"}
          </button>
          <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void run("forget")}>
            <Unlink size={14} /> 解除配对
          </button>
        </div>
      </> : code ? <>
        <div className="desktop-link-code">
          <QRCodeSVG key={code} ref={measureQR} value={code} size={qrSize} level="M" marginSize={4} title="WeTerm 手机配对码" />
          <p>{modeNames[currentMode]} · 用手机 WeTerm 扫码 · 一次有效，剩余 {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</p>
          <p>本机编号 {status?.deviceId?.slice(0, 12)} · 含本机网络地址，请勿转发</p>
        </div>
        <div className="desktop-link-actions">
          <input className="settings-num" value={code} readOnly onFocus={e => e.target.select()} aria-label="配对码" />
          <button className="btn btn-sm" onClick={async () => {
            try { await navigator.clipboard.writeText(code); setCopied(true); }
            catch { setError("请在左侧选中配对码后手动复制。"); }
          }}>
            {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? "已复制" : "复制"}
          </button>
          <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void run("cancel")}>取消</button>
        </div>
      </> : <>
        <LinkModePicker value={mode} disabled={busy || !status} onChange={next => {
          setMode(next);
          setError("");
        }} />
        <p>{modeHelp[mode]}</p>
        {mode === "custom" && <label className="desktop-link-label">
          iroh 中继地址 · 每行一个，最多 3 个
          <textarea value={relay} rows={2} placeholder="https://relay.example.com"
            autoCorrect="off" spellCheck={false} disabled={busy}
            onChange={e => { setRelay(e.target.value); setError(""); }} />
        </label>}
        {mode !== "direct" && <p>{mode === "smart" ? "公共服务有限速。" : ""}中继可见设备标识、网络地址和流量大小。</p>}
        <button className="btn btn-sm btn-primary" disabled={busy || !status || (mode === "custom" && !relay.trim())} onClick={() => void run("invite")}>
          <QrCode size={15} /> {busy ? "处理中…" : "生成配对二维码"}
        </button>
        {!status && error && <button className="btn btn-sm" onClick={() => void run("forget")}>清除配对记录</button>}
      </>}
      {(error || status?.error) && <p role="alert">{error || status?.error}</p>}
    </fieldset>
  );
}
