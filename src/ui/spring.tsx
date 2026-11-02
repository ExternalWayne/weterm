import { createPortal } from "react-dom";
import { useEffect, useRef, useState } from "react";
import type { CSSProperties, HTMLAttributes, ReactNode } from "react";

type Motion = "fade" | "pop";

interface SpringConfig {
  stiffness?: number;
  damping?: number;
  mass?: number;
}

const DEFAULT_CONFIG: SpringConfig = { stiffness: 170, damping: 24, mass: 1 };

function springStep(
  current: number,
  target: number,
  velocity: number,
  dt: number,
  config: SpringConfig,
) {
  const { stiffness = 170, damping = 24, mass = 1 } = config;
  const accel = (-stiffness * (current - target) - damping * velocity) / mass;
  const nextVelocity = velocity + accel * dt;
  const nextValue = current + nextVelocity * dt;
  return { value: nextValue, velocity: nextVelocity };
}

function prefersReducedMotion() {
  return typeof window !== "undefined"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function useSpringPresence(show: boolean, motion: Motion = "pop", config?: SpringConfig) {
  const [mounted, setMounted] = useState(show);
  const [progress, setProgress] = useState(show ? 1 : 0);
  const valueRef = useRef(show ? 1 : 0);
  const velocityRef = useRef(0);
  const targetRef = useRef(show ? 1 : 0);
  const lastTimeRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const configRef = useRef(config);
  configRef.current = config;

  useEffect(() => {
    if (prefersReducedMotion()) {
      valueRef.current = show ? 1 : 0;
      velocityRef.current = 0;
      targetRef.current = show ? 1 : 0;
      setProgress(show ? 1 : 0);
      setMounted(show);
      return;
    }

    targetRef.current = show ? 1 : 0;
    if (show) setMounted(true);
    lastTimeRef.current = null;

    const tick = (now: number) => {
      if (lastTimeRef.current == null) lastTimeRef.current = now;
      const dt = Math.min(0.032, (now - lastTimeRef.current) / 1000);
      lastTimeRef.current = now;

      const next = springStep(
        valueRef.current,
        targetRef.current,
        velocityRef.current,
        dt,
        configRef.current ?? DEFAULT_CONFIG,
      );
      valueRef.current = next.value;
      velocityRef.current = next.velocity;
      setProgress(next.value);

      const settled =
        Math.abs(valueRef.current - targetRef.current) < 0.001 &&
        Math.abs(velocityRef.current) < 0.05;

      if (!show && settled) {
        setMounted(false);
        return;
      }
      if (show && settled) {
        valueRef.current = 1;
        velocityRef.current = 0;
        setProgress(1);
        return;
      }
      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    };
  }, [show]);

  const style: CSSProperties = motion === "fade"
    ? { opacity: progress, willChange: "opacity" }
    : {
        opacity: progress,
        transform: `translate3d(0, ${(1 - progress) * 10}px, 0) scale(${0.96 + 0.04 * progress})`,
        willChange: "opacity, transform",
      };

  return { mounted, style };
}

interface SpringSurfaceProps extends HTMLAttributes<HTMLDivElement> {
  show: boolean;
  motion?: Motion;
  children?: ReactNode;
}

export function SpringSurface({ show, motion = "pop", style, children, ...rest }: SpringSurfaceProps) {
  const { mounted, style: springStyle } = useSpringPresence(show, motion);
  if (!mounted) return null;
  const content = (
    <div style={{ ...style, ...springStyle, pointerEvents: show ? undefined : "none" }} {...rest}>
      {children}
    </div>
  );
  return rest.className?.includes("context-menu") ? createPortal(content, document.body) : content;
}

interface ModalProps extends HTMLAttributes<HTMLDivElement> {
  show: boolean;
  onClose?: () => void;
  panelClassName?: string;
  width?: number | string;
  maxWidth?: number | string;
}

export function Modal({
  show,
  onClose,
  className,
  panelClassName,
  width,
  maxWidth,
  style,
  children,
  ...rest
}: ModalProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose); closeRef.current = onClose;
  useEffect(() => {
    if (!show) return;
    const previous = document.activeElement as HTMLElement | null;
    const focusable = () => Array.from(rootRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex="0"]') ?? []).filter(el => el.getClientRects().length);
    const frame = requestAnimationFrame(() => (focusable()[0] ?? rootRef.current)?.focus());
    const key = (e: KeyboardEvent) => {
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      if (dialogs[dialogs.length - 1] !== rootRef.current) return;
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeRef.current?.(); }
      if (e.key === "Tab") {
        const items = focusable(); const first = items[0]; const last = items[items.length - 1];
        if (!first) { e.preventDefault(); rootRef.current?.focus(); }
        else if (e.shiftKey && (document.activeElement === first || !rootRef.current?.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && (document.activeElement === last || !rootRef.current?.contains(document.activeElement))) { e.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener("keydown", key, true);
    return () => { cancelAnimationFrame(frame); document.removeEventListener("keydown", key, true); if (previous?.isConnected) previous.focus(); };
  }, [show]);
  const panel = `modal${className ? ` ${className}` : ""}${panelClassName ? ` ${panelClassName}` : ""}`;
  return createPortal(
    <SpringSurface show={show} motion="fade" className="modal-overlay" onClick={e => { if (e.target === e.currentTarget) onClose?.(); }}>
      <div ref={rootRef} role="dialog" aria-modal={show ? "true" : undefined} aria-label={rest['aria-label'] || "Weterm dialog"} tabIndex={-1} className={panel} style={{ width, maxWidth, ...style }} {...rest}>
        {children}
      </div>
    </SpringSurface>, document.body,
  );
}

export function useLast<T>(value: T): T {
  const ref = useRef(value);
  if (value) ref.current = value;
  return ref.current;
}

export function clampMenuPoint(x: number, y: number, width = 200, height = 260) {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  return {
    x: Math.max(8, Math.min(x, vw - width - 8)),
    y: Math.max(8, Math.min(y, vh - height - 8)),
  };
}
