import { useEffect, useRef, useState } from "react";

interface Props { direction: "horizontal" | "vertical"; onResize: (delta: number) => void; }
export default function ResizeHandle({ direction, onResize }: Props) {
  const start = useRef<number | null>(null);
  const previous = useRef({ cursor: "", userSelect: "" });
  const [active, setActive] = useState(false);
  const end = () => {
    if (start.current === null) return;
    start.current = null;
    setActive(false);
    Object.assign(document.body.style, previous.current);
  };
  useEffect(() => end, []);
  return <div className={`resize-handle ${direction}${active ? " active" : ""}`} role="separator" tabIndex={0}
    aria-orientation={direction} aria-label="Resize panels"
    title="Drag to resize"
    onPointerDown={e => {
      if (e.button !== 0) return;
      e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId);
      start.current = direction === "vertical" ? e.clientX : e.clientY;
      setActive(true);
      previous.current = { cursor: document.body.style.cursor, userSelect: document.body.style.userSelect };
      document.body.style.cursor = direction === "vertical" ? "col-resize" : "row-resize";
      document.body.style.userSelect = "none";
    }}
    onPointerMove={e => {
      if (start.current === null) return;
      const pos = direction === "vertical" ? e.clientX : e.clientY;
      onResize(pos - start.current); start.current = pos;
    }}
    onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end}
    onKeyDown={e => {
      const negative = direction === "vertical" ? "ArrowLeft" : "ArrowUp";
      const positive = direction === "vertical" ? "ArrowRight" : "ArrowDown";
      if (e.key === negative || e.key === positive) { e.preventDefault(); onResize((e.key === negative ? -1 : 1) * (e.shiftKey ? 40 : 10)); }
    }} />;
}
