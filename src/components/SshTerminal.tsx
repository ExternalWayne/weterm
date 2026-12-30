import { useEffect, useRef, forwardRef, useImperativeHandle, memo } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Terminal } from "xterm";
import { FitAddon } from "xterm-addon-fit";
import "xterm/css/xterm.css";
import type { SessionConfig } from "../types";
import { showToast } from "../toastStore";
import { isTerminalClosing } from "../terminalClose";
import { getTerminalTheme } from "../terminalTheme";

interface Props { session: SessionConfig; disconnectMessage?: string; onConnectionChange?: (connected: boolean) => void; onCommand?: (command: string) => void; fontSize?: number; fontFamily?: string; onFontSizeChange?: (size: number) => void; isRecording?: boolean; onRecordingData?: (data: string, type: "output" | "input") => void; onPasteConfirm?: (text: string) => Promise<boolean>; terminalBgColor?: string; terminalFgColor?: string; }

export interface SshTerminalHandle {
  pasteText: (text: string) => void;
  /** Send raw terminal input (special keys, escape sequences) through onData. */
  sendData: (data: string) => void;
  /** Focus the terminal input (used by the mobile keyboard button/tap handler). */
  focus: () => void;
}

const SshTerminal = memo(forwardRef<SshTerminalHandle, Props>(function SshTerminal({ session, disconnectMessage, onConnectionChange, onCommand, fontSize, fontFamily, onFontSizeChange, isRecording, onRecordingData, onPasteConfirm, terminalBgColor, terminalFgColor }, ref) {
  const elRef = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const poll = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cmdBuf = useRef("");
  const writeQueue = useRef<Promise<void>>(Promise.resolve());
  const sendDataRef = useRef<(data: string) => void>(() => {});
  const onConnectionChangeRef = useRef(onConnectionChange);
  onConnectionChangeRef.current = onConnectionChange;
  const onCommandRef = useRef(onCommand);
  onCommandRef.current = onCommand;
  const onFontSizeChangeRef = useRef(onFontSizeChange);
  onFontSizeChangeRef.current = onFontSizeChange;
  const isRecordingRef = useRef(isRecording);
  isRecordingRef.current = isRecording;
  const onRecordingDataRef = useRef(onRecordingData);
  onRecordingDataRef.current = onRecordingData;
  const onPasteConfirmRef = useRef(onPasteConfirm);
  onPasteConfirmRef.current = onPasteConfirm;

  // Expose pasteText so parent can insert text into the terminal (e.g. double-click activity log)
  // Writes directly to PTY only — PTY echo handles display, avoiding double-render
  useImperativeHandle(ref, () => ({
    pasteText: (text: string) => {
      term.current?.paste(text);
      term.current?.focus();
    },
    sendData: (data: string) => {
      sendDataRef.current(data);
    },
    focus: () => {
      term.current?.focus();
    },
  }), [session.id]);

  useEffect(() => {
    if (!elRef.current) return;
    let disposed = false;
    let readFailed = false;
    const t = new Terminal({
      cursorBlink: true, cursorStyle: "block",
      fontSize: fontSize ?? 13, scrollback: 2000,
      allowTransparency: false,
      fontFamily: fontFamily ?? "'JetBrains Mono', 'SF Mono', 'Cascadia Code', 'Consolas', monospace",
      theme: getTerminalTheme(terminalBgColor, terminalFgColor),
    });
    const fit = new FitAddon();
    t.loadAddon(fit);
    t.open(elRef.current);
    term.current = t;
    fitRef.current = fit;

    // iOS WKWebView only opens the software keyboard when focus() is called
    // synchronously from a real touch/click gesture. xterm focuses its hidden
    // helper textarea from a synthetic mousedown, which is not reliable on
    // touch devices, so explicitly focus it on tap/touchend as well.
    const hostEl = elRef.current;
    let touchStartX = 0;
    let touchStartY = 0;
    const onHostTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
    };
    const onHostTouchEnd = (e: TouchEvent) => {
      const touch = e.changedTouches[0];
      if (!touch) return;
      // Ignore scroll/drag gestures; only focus on taps.
      if (Math.abs(touch.clientX - touchStartX) > 10 || Math.abs(touch.clientY - touchStartY) > 10) return;
      t.focus();
    };
    const onHostClick = () => { t.focus(); };
    // Capture phase so xterm's own touch handling cannot swallow the gesture.
    hostEl.addEventListener("touchstart", onHostTouchStart, { passive: true, capture: true });
    hostEl.addEventListener("touchend", onHostTouchEnd, { passive: true, capture: true });
    hostEl.addEventListener("click", onHostClick, { capture: true });

    // Raw input injected by the on-screen key bar (Esc, Tab, Ctrl+C, arrows).
    // Shares the write queue so it stays ordered with typed input and paste.
    const writeError = (e: unknown) => {
      if (!disposed && !isTerminalClosing(session)) showToast(`Terminal write failed: ${e}`);
    };
    sendDataRef.current = (data: string) => {
      writeQueue.current = writeQueue.current.then(async () => {
        if (disposed || readFailed) return;
        await invoke("ssh_terminal_write", { id: session.id, data });
      }).catch(writeError);
    };

    // Use onData — handles ALL keyboard input including:
    // regular keys, Enter, Backspace, Tab, arrows, Ctrl+key, paste, etc.
    // Fire-and-forget: PTY echo/output is captured by the polling loop below.
    t.onData((data) => {
      // Serialize writes and confirmation so typing cannot overtake a pending paste.
      writeQueue.current = writeQueue.current.then(async () => {
        if (disposed || readFailed) return;
        const isPaste = /[\r\n]/.test(data) && data.length > 1;
        if (isPaste && onPasteConfirmRef.current && !await onPasteConfirmRef.current(data)) return;
        if (disposed) return;
        // Only log a simple, visibly echoed command. Hidden password input and
        // edited shell history are not reconstructed from raw keystrokes.
        if (data === "\r") {
          const buf = t.buffer.active;
          const cursorLine = buf.baseY + buf.cursorY;
          const inViewport = cursorLine >= buf.viewportY && cursorLine < buf.viewportY + t.rows;
          const line = buf.getLine(cursorLine)?.translateToString(true) ?? "";
          const command = cmdBuf.current.trim();
          if (inViewport && command && line.trimEnd().endsWith(command)) onCommandRef.current?.(command);
          cmdBuf.current = "";
        } else if (data === "\x7f" || data === "\x08") {
          cmdBuf.current = cmdBuf.current.slice(0, -1);
        } else if (data.length === 1 && /^[^\x00-\x1f\x7f]$/.test(data)) {
          cmdBuf.current = (cmdBuf.current + data).slice(-4096);
        } else {
          // Paste, multi-line input, Ctrl+C, escape sequences and other controls invalidate the tracked line.
          cmdBuf.current = "";
        }
        await invoke("ssh_terminal_write", { id: session.id, data });
      }).catch(writeError);
    });

    // Notify PTY of terminal dimensions so apps like vim/top render correctly
    t.onResize(({ cols, rows }) => {
      invoke("ssh_terminal_resize", { id: session.id, cols, rows }).catch(() => {});
    });

    // Poll PTY output with chained timeouts — handles both echo and command
    // output without letting slow IPC calls stack up into a backlog. Idle
    // polling backs off, and transient read failures retry with backoff
    // instead of permanently disabling the terminal.
    let idleDelay = 60;
    let retryCount = 0;
    let lastError = "";
    const tick = async () => {
      let nextDelay = idleDelay;
      try {
        const o = await invoke<string>("ssh_terminal_read", { id: session.id });
        if (!disposed) {
          if (readFailed) {
            readFailed = false;
            onConnectionChangeRef.current?.(true);
            t.options.disableStdin = false;
            lastError = "";
            idleDelay = 60;
          }
          retryCount = 0;
          if (o) {
            t.write(o);
            // Recap recording: capture PTY output
            if (isRecordingRef.current) {
              onRecordingDataRef.current?.(o, "output");
            }
            idleDelay = 60;
            nextDelay = 25;
          } else {
            nextDelay = idleDelay;
            idleDelay = Math.min(300, Math.round(idleDelay * 1.5));
          }
        }
      } catch (e) {
        if (!disposed) {
          const expected = isTerminalClosing(session);
          const message = expected ? "SSH session closed." : disconnectMessage ?? String(e);
          if (!readFailed) {
            readFailed = true;
            onConnectionChangeRef.current?.(false);
            t.options.disableStdin = true;
            if (!expected) showToast(`${session.name}: ${message}`);
          }
          if (message !== lastError) {
            lastError = message;
            t.write(expected ? `\r\n${message}\r\n` : `\r\n\x1b[31m${message}\x1b[0m\r\n`);
          }
          nextDelay = [500, 1000, 2000][Math.min(retryCount, 2)];
          retryCount += 1;
        }
      }
      if (!disposed) poll.current = setTimeout(tick, nextDelay);
    };
    poll.current = setTimeout(tick, 20);

    // Initial fit + PTY resize notification
    const fitVisible = () => {
      if (!disposed && elRef.current && elRef.current.clientWidth > 0 && elRef.current.clientHeight > 0) fit.fit();
    };
    fitVisible();
    const initialFit = setTimeout(fitVisible, 50);
    const ro = new ResizeObserver(fitVisible);
    ro.observe(elRef.current);

    // Ctrl/Cmd + Scroll wheel to adjust font size — document-level capture
    // ensures we intercept before xterm.js internal handlers
    const onWheel = (e: WheelEvent) => {
      if (!elRef.current?.contains(e.target as Node)) return;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        e.stopPropagation();
        const delta = e.deltaY > 0 ? -1 : 1;
        const newSize = Math.max(8, Math.min(32, (t.options.fontSize ?? fontSize ?? 13) + delta));
        t.options.fontSize = newSize;
        fit.fit();
        onFontSizeChangeRef.current?.(newSize);
      }
    };
    document.addEventListener("wheel", onWheel, { passive: false, capture: true });

    return () => {
      disposed = true;
      clearTimeout(initialFit);
      if (poll.current) { clearTimeout(poll.current); poll.current = null; }
      document.removeEventListener("wheel", onWheel, { capture: true });
      hostEl.removeEventListener("touchstart", onHostTouchStart, { capture: true });
      hostEl.removeEventListener("touchend", onHostTouchEnd, { capture: true });
      hostEl.removeEventListener("click", onHostClick, { capture: true });
      ro.disconnect();
      term.current = null;
      fitRef.current = null;
      t.dispose();
    };
  }, [session.id]);

  // Update terminal options when font settings change via Settings modal
  // (without recreating the terminal — only session change does that)
  useEffect(() => {
    const t = term.current;
    if (!t) return;
    if (fontSize !== undefined) t.options.fontSize = fontSize;
    if (fontFamily !== undefined) t.options.fontFamily = fontFamily;
    if (elRef.current?.clientWidth && elRef.current?.clientHeight) fitRef.current?.fit();
  }, [fontSize, fontFamily]);

  // Hot-swap terminal background color without recreating the terminal
  useEffect(() => {
    const t = term.current;
    if (!t) return;
    const update = () => { t.options.theme = getTerminalTheme(terminalBgColor, terminalFgColor); };
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "style"] });
    return () => observer.disconnect();
  }, [terminalBgColor, terminalFgColor]);

  return <div ref={elRef} className="term" />;
}));

export default SshTerminal;
