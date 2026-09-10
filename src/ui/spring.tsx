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
        filter: `blur(${(1 - progress) * 8}px)`,
        willChange: "opacity, transform, filter",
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
  return (
    <div style={{ ...style, ...springStyle }} {...rest}>
      {children}
    </div>
  );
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
  const panel = `modal${className ? ` ${className}` : ""}${panelClassName ? ` ${panelClassName}` : ""}`;
  return (
    <SpringSurface show={show} motion="fade" className="modal-overlay" onClick={onClose}>
      <SpringSurface
        show={show}
        motion="pop"
        className={panel}
        style={{ width, maxWidth, ...style }}
        onClick={e => e.stopPropagation()}
        {...rest}
      >
        {children}
      </SpringSurface>
    </SpringSurface>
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
