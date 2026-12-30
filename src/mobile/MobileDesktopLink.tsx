import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ask } from "@tauri-apps/plugin-dialog";
import { ChevronRight, Monitor, RefreshCw, ScanLine, Unlink, X } from "lucide-react";
import { applyLinkClose, formatAddress, linkDisplay, nextRefreshMs, pairingInput, targetStatus } from "./desktopLink";
import { modeNames, modeHelp, pathLabel, type LinkMode } from "../linkMode";
import LinkModePicker from "../components/LinkModePicker";
import type { DesktopTarget, LinkTransition, PhoneLink } from "./desktopLink";

interface Props {
  disabled: boolean;
  onConnect: (target: DesktopTarget, desktopId: string) => void;
  onLinkClosing: (desktopId: string) => () => void;
}

export default function MobileDesktopLink({ disabled, onConnect, onLinkClosing }: Props) {
  const [link, setLink] = useState<PhoneLink | null>(null);
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState("");
  const [preview, setPreview] = useState<PhoneLink | null>(null);
  const [busy, setBusy] = useState(false);
  const [transition, setTransition] = useState<LinkTransition>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [readError, setReadError] = useState("");
  const revision = useRef(0);
  const inFlight = useRef(false);
  const refreshQueued = useRef(false);
  const lastClosed = useRef<number | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const codeInput = useRef<HTMLInputElement>(null);

  const load = useCallback(async (sync: boolean, refresh = false) => {
    if (document.hidden) return;
    if (inFlight.current) {
      if (refresh) {
        refreshQueued.current = true;
        setRefreshing(true);
      }
      return;
    }
    window.clearTimeout(timer.current);
    const version = revision.current;
    inFlight.current = true;
    refreshQueued.current = false;
    if (refresh) setRefreshing(true);
    try {
      const next = await invoke<PhoneLink>("phone_link_status", { sync, refresh });
      if (revision.current !== version) return;
      setLink(applyLinkClose(next, lastClosed.current));
      setReadError("");
      if (next.desktopId) timer.current = window.setTimeout(() => void load(true), sync ? nextRefreshMs(next) : 0);
    } catch (e) {
      if (revision.current !== version) return;
      setLink(prev => prev ? { ...prev, path: null, connectionId: null, connected: false } : null);
      setReadError(String(e));
      timer.current = window.setTimeout(() => void load(true), 15000);
    } finally {
      if (revision.current === version) {
        inFlight.current = false;
        if (refreshQueued.current && !document.hidden) void load(true, true);
        else setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    let stopped = false;
    const unlisten = listen<number>("desktop-link-closed", ({ payload }) => {
      if (stopped) return;
      lastClosed.current = Math.max(lastClosed.current ?? -1, payload);
      setLink(current => applyLinkClose(current, payload));
    }).catch(() => undefined); // Polling also covers a suspended WebView.
    void load(false);
    const wake = () => { if (!document.hidden) void load(true, true); };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    return () => {
      stopped = true;
      void unlisten.then(stop => stop?.());
      revision.current++;
      inFlight.current = false;
      window.clearTimeout(timer.current);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
    };
  }, [load]);

  function close() {
    setCode("");
    setPreview(null);
    setError("");
    setOpen(false);
  }

  async function review(scan: boolean) {
    setBusy(true);
    setError("");
    try {
      const value = scan ? await invoke<string | null>("scan_desktop_code") : pairingInput(codeInput.current?.value ?? code);
      if (!value) return;
      setCode(value);
      setPreview(await invoke<PhoneLink>("phone_link_preview", { code: value }));
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function changePairing(action: "pair" | "forget" | "restrict", directOnly = false) {
    if (busy) return;
    if (action === "restrict" && (!link || !await ask(`切换到${directOnly ? "仅直连" : modeNames[link.mode]}将断开当前经 Mac 的会话，随后重新连接电脑。`, {
      title: "切换连接模式？", kind: "warning", okLabel: "切换模式", cancelLabel: "取消",
    }).catch(() => false))) return;
    if (action === "forget" && !await ask("当前经 Mac 的会话会断开。再次连接前，请在 Mac 上解除旧配对并重新扫码。", {
      title: "解除电脑配对？", kind: "warning", okLabel: "解除配对", cancelLabel: "取消",
    }).catch(() => false)) return;
    setBusy(true);
    if (action === "restrict" && link) setTransition(directOnly ? "direct" : link.mode);
    if (action === "forget") setTransition("forget");
    const undoClose = action !== "pair" && link?.desktopId ? onLinkClosing(link.desktopId) : null;
    setError("");
    const version = ++revision.current;
    inFlight.current = true;
    refreshQueued.current = false;
    setRefreshing(false);
    window.clearTimeout(timer.current);
    let next: PhoneLink | null = null;
    try {
      if (action === "forget") {
        await invoke("phone_link_forget");
        if (revision.current !== version) return;
        setLink(null);
      } else {
        const paired = action === "pair"
          ? await invoke<PhoneLink>("phone_link_pair", { code, directOnly: preview?.directOnly ?? false })
          : await invoke<PhoneLink>("phone_link_restrict", { directOnly });
        if (revision.current !== version) return;
        next = applyLinkClose(paired, lastClosed.current);
        setLink(next);
      }
      setReadError("");
      if (action !== "restrict") close();
    } catch (e) {
      undoClose?.();
      if (revision.current === version) setError(String(e));
    } finally {
      if (revision.current === version) {
        setBusy(false);
        setTransition(null);
        inFlight.current = false;
        if (refreshQueued.current && !document.hidden) void load(true, true);
        else if (next) timer.current = window.setTimeout(() => void load(true), nextRefreshMs(next));
        else void load(false);
      }
    }
  }

  const paired = !!link?.desktopId;
  const device = paired ? link : preview;
  const display = device && linkDisplay(device, transition);
  const mode = display?.mode ?? "smart";
  function selectMode(next: LinkMode) {
    if (!device || next === mode) return;
    if (paired) void changePairing("restrict", next === "direct");
    else setPreview({ ...device, directOnly: next === "direct" });
  }
  return (
    <section className="m-section m-desktop-link">
      <div className="m-section-head">
        <h2 className="m-section-title">通过 Mac 连接</h2>
        {paired && <button className="m-link-refresh" disabled={refreshing || busy} onClick={() => void load(true, true)}>
          <RefreshCw size={14} className={refreshing ? "m-link-spinning" : ""} /> 刷新
        </button>}
      </div>
      <div className="m-card-list">
        <div className="m-conn-row m-link-device" data-online={paired ? !!link?.connected : undefined}>
          <button className="m-conn-main" disabled={disabled} onClick={() => setOpen(true)}>
            <span className="m-conn-avatar">{paired ? <Monitor size={20} /> : <ScanLine size={20} />}</span>
            <span className="m-conn-text">
              <span className="m-conn-name">{paired ? `Mac · ${link?.desktopId?.slice(0, 12)}` : "扫码连接电脑"}</span>
              <span className="m-conn-detail">{paired
                ? (link?.connected ? pathLabel(link.path, true) : "断开 · 管理配对")
                : "扫描 WeTerm 二维码或粘贴配对码"}</span>
            </span>
            <ChevronRight size={18} className="m-chevron" />
          </button>
        </div>
        {link?.desktopId && link.targets.map(target => {
          const state = targetStatus(link, target);
          const address = formatAddress(target);
          return (
            <div key={address} className="m-conn-row m-link-target" data-state={state}>
              <button className="m-conn-main" disabled={disabled || state === "断开"}
                onClick={() => { if (link.desktopId) onConnect(target, link.desktopId); }}>
                <span className="m-conn-avatar"><Monitor size={19} aria-hidden /></span>
                <span className="m-conn-text">
                  <span className="m-conn-name">{address}</span>
                  {state === "可连接" && <span className="m-conn-detail">{pathLabel(link.path, true)}</span>}
                </span>
                <span className="m-link-state">{state}</span>
                {state !== "断开" && <ChevronRight size={18} className="m-chevron" />}
              </button>
            </div>
          );
        })}
      </div>
      {paired && link?.connected && !link.targets.length && (
        <p className="m-field-hint">请先在 Mac 的 WeTerm 中保存一个 SSH IP 地址。域名不会共享。</p>
      )}
      {!transition && (readError || link?.error) && <p className="m-field-hint" role="status">{readError || link?.error}</p>}
      {/* A fixed child of iOS's scrolling list can be clipped to its viewport. */}
      {open && createPortal(
        <div className="m-form-screen" role="dialog" aria-modal="true" aria-label="电脑配对">
          <header className="m-form-head">
            <button className="m-form-cancel" disabled={busy} onClick={close}><X size={18} /> 关闭</button>
            <h2>{paired ? "管理配对" : "连接电脑"}</h2>
            <span className="m-link-spacer" />
          </header>
          <div className="m-form-body">
            <div className="m-form-brand">
              <span className="m-form-brand-icon"><Monitor size={22} /></span>
              <div>
                <div className="m-form-brand-title">{device ? `Mac · ${device.desktopId?.slice(0, 12)}` : "配对 Mac 上的 WeTerm"}</div>
                <div className="m-form-brand-sub">{paired ? display?.detail : device ? "请先核对 Mac 设置中显示的编号" : "打开 Mac 设置 → 手机连接 → 生成配对二维码"}</div>
              </div>
            </div>
            {!device && !readError && <>
              <button className="m-btn m-btn-primary m-btn-block m-btn-lg" disabled={busy} onClick={() => void review(true)}>
                <ScanLine size={20} /> 扫描二维码
              </button>
              <label className="m-field">
                <span>或粘贴配对码</span>
                <input ref={codeInput} value={code} placeholder="WT2.…" inputMode="url" autoComplete="off" autoCorrect="off" autoCapitalize="off"
                  spellCheck={false} maxLength={1024} disabled={busy} onChange={e => { setCode(e.target.value); setError(""); }} />
              </label>
              <button className="m-btn m-btn-block" disabled={busy || !code.trim()} onClick={() => void review(false)}>核对配对信息</button>
            </>}
            {device && <>
              <div className="m-card-list m-link-details">
                <p>连接模式</p>
                {device.canRestrict
                  ? <LinkModePicker value={mode} allowed={[device.mode, "direct"]} onChange={selectMode} disabled={busy} />
                  : <strong>{modeNames[mode]}</strong>}
                <p>{modeHelp[mode]}</p>
                {mode === "custom" && device.relays.map(url => <strong key={url}>{url}</strong>)}
                {mode !== "direct" && <p>中继可见设备标识、网络地址和流量大小。</p>}
                {paired && <p>延迟为 iPhone 与 Mac 之间的往返时间。更换中继需在 Mac 上重新配对。</p>}
                {paired && display?.error && <p role="status">{display.error}</p>}
              </div>
              <p className="m-field-hint">Mac 必须保持联网并打开 WeTerm。仅能访问 Mac 保存的 IP 和端口，SSH 登录由本机完成。</p>
              {!paired && <>
                <button className="m-btn m-btn-primary m-btn-block m-btn-lg" disabled={busy} onClick={() => void changePairing("pair")}>
                  {busy ? "配对中…" : "确认配对"}
                </button>
                <button className="m-btn m-btn-block" disabled={busy} onClick={() => { setCode(""); setPreview(null); setError(""); }}>重新扫码或输入</button>
              </>}
            </>}
            {!transition && readError && <p role="alert" className="m-error">{readError}</p>}
            {(paired || readError) && <button className="m-btn m-btn-block m-link-forget" disabled={busy} onClick={() => void changePairing("forget")}>
              <Unlink size={17} /> 解除配对
            </button>}
            {error && <div className="m-error m-form-error" role="alert">{error}</div>}
          </div>
        </div>,
        document.querySelector(".m-app") ?? document.body,
      )}
    </section>
  );
}
