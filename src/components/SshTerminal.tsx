import { useEffect, useRef, forwardRef, useImperativeHandle, memo } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Terminal } from "xterm";
import { FitAddon } from "xterm-addon-fit";
import "xterm/css/xterm.css";
import type { SessionConfig } from "../types";
import { showToast } from "../toastStore";
import { getTerminalTheme } from "../terminalTheme";

interface Props { session: SessionConfig; onCommand?: (command: string) => void; fontSize?: number; fontFamily?: string; onFontSizeChange?: (size: number) => void; isRecording?: boolean; onRecordingData?: (data: string, type: "output" | "input") => void; onPasteConfirm?: (text: string) => Promise<boolean>; terminalBgColor?: string; terminalFgColor?: string; }

export interface SshTerminalHandle {
  pasteText: (text: string) => void;
}

const SshTerminal = memo(forwardRef<SshTerminalHandle, Props>(function SshTerminal({ session, onCommand, fontSize, fontFamily, onFontSizeChange, isRecording, onRecordingData, onPasteConfirm, terminalBgColor, terminalFgColor }, ref) {
  const elRef = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const poll = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cmdBuf = useRef("");
  const writeQueue = useRef<Promise<void>>(Promise.resolve());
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
  }), [session.id]);

  useEffect(() => {
    if (!elRef.current) return;
    let disposed = false;
    let readFailed = false;
    const t = new Terminal({
      cursorBlink: true, cursorStyle: "block",
      fontSize: fontSize ?? 13, scrollback: 2000,
      allowTransparency: false,
      fontFamily: fontFamily ?? "'JetBrains Mono', 'SF Mono', monospace",
      theme: getTerminalTheme(terminalBgColor, terminalFgColor),
    });
    const fit = new FitAddon();
    t.loadAddon(fit);
    t.open(elRef.current);
    term.current = t;
    fitRef.current = fit;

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
          const line = t.buffer.active.getLine(t.buffer.active.baseY + t.buffer.active.cursorY)?.translateToString(true) ?? "";
          const command = cmdBuf.current.trim();
          if (command && line.trimEnd().endsWith(command)) onCommandRef.current?.(command);
          cmdBuf.current = "";
        } else if (data === "\x7f") cmdBuf.current = cmdBuf.current.slice(0, -1);
        else if (/^[^\x00-\x1f\x7f]+$/.test(data)) cmdBuf.current += data;
        else cmdBuf.current = "";
        await invoke("ssh_terminal_write", { id: session.id, data });
      }).catch(e => { if (!disposed) showToast(`Terminal write failed: ${e}`); });
    });

    // Notify PTY of terminal dimensions so apps like vim/top render correctly
    t.onResize(({ cols, rows }) => {
      invoke("ssh_terminal_resize", { id: session.id, cols, rows }).catch(() => {});
    });

    // Poll PTY output with chained timeouts — handles both echo and command
    // output without letting slow IPC calls stack up into a backlog.
    const tick = async () => {
      try {
        const o = await invoke<string>("ssh_terminal_read", { id: session.id });
        if (o && !disposed) {
          t.write(o);
          // Recap recording: capture PTY output
          if (isRecordingRef.current) {
            onRecordingDataRef.current?.(o, "output");
          }
        }
      } catch (e) {
        if (!disposed) {
          readFailed = true;
          t.options.disableStdin = true;
          t.write(`\r\n\x1b[31m${String(e)}\x1b[0m\r\n`);
          showToast(`${session.name}: ${e}`);
        }
      }
      if (!disposed && !readFailed) poll.current = setTimeout(tick, 30);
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
