import { useCallback, useSyncExternalStore } from "react";
import type { StatusInfo, TransferItem } from "../App";
import { progressStore } from "../progressStore";
import { summarizeTransfers } from "../transferSummary";

interface Props {
  statusInfo: StatusInfo;
  transfers: TransferItem[];
  isConnected: boolean;
  showCpu: boolean;
  showMem: boolean;
  showLoginTime: boolean;
  showDuration: boolean;
  statusStyle: "text" | "circles";
}

function duration(ms: number): string {
  if (!ms) return "--";
  const s = Math.floor((Date.now() - ms) / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d`;
}

function loginTimeStr(ms: number): string {
  if (!ms) return "--";
  const d = new Date(ms);
  return `${d.toLocaleDateString()} ${d.toLocaleTimeString()}`;
}

function toPct(v: string): number {
  const n = parseFloat(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0;
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}

function fmtSpeed(s: number): string {
  if (!Number.isFinite(s) || s <= 0) return "0 B/s";
  if (s < 1024) return `${Math.round(s)} B/s`;
  if (s < 1048576) return `${(s / 1024).toFixed(s < 10240 ? 1 : 0)} KB/s`;
  return `${(s / 1048576).toFixed(1)} MB/s`;
}

function Ring({ value, color, label, title }: {
  value: number;
  color: string;
  label: string;
  title: string;
}) {
  return (
    <span className="bb-ring-item" title={title}>
      <span className="bb-ring-label">{label}</span>
      <span
        className="bb-ring"
        style={{ background: `conic-gradient(${color} ${value * 3.6}deg, var(--bd) 0deg)` }}
      >
        <span className="bb-ring-inner">
          <span className="bb-ring-value">{Math.round(value)}%</span>
        </span>
      </span>
    </span>
  );
}

export default function BottomBar({
  statusInfo, transfers, isConnected, showCpu, showMem, showLoginTime, showDuration, statusStyle,
}: Props) {
  const subscribe = useCallback((cb: () => void) => progressStore.subscribe(cb), []);
  const getSnapshot = useCallback(() => progressStore.getSnapshot(), []);
  const liveProgress = useSyncExternalStore(subscribe, getSnapshot);
  const summaries = summarizeTransfers(transfers, liveProgress);

  const anyInfo = showCpu || showMem || showLoginTime || showDuration;
  const memTotal = parseFloat(statusInfo.memTotalGb);
  const memUsed = parseFloat(statusInfo.memUsedGb);
  const memPct = Number.isFinite(memTotal) && Number.isFinite(memUsed) && memTotal > 0
    ? Math.max(0, Math.min(100, (memUsed / memTotal) * 100))
    : 0;
  const circles = statusStyle === "circles" && isConnected;

  return (
    <div className="bottom-bar">
      <div className="bb-left">
        {isConnected ? (
          <>
            {circles ? (
              <>
                {showCpu && (
                  <Ring
                    value={toPct(statusInfo.cpuPercent)}
                    color="var(--ac)"
                    label="CPU"
                    title={`CPU ${statusInfo.cpuPercent}%`}
                  />
                )}
                {showMem && (
                  <Ring
                    value={memPct}
                    color="var(--grn)"
                    label="MEM"
                    title={`Memory ${statusInfo.memUsedGb}/${statusInfo.memTotalGb} GB`}
                  />
                )}
              </>
            ) : (
              <>
                {showCpu && (
                  <span className="bb-item" title="CPU usage">
                    <span className="bb-label">CPU</span> {statusInfo.cpuPercent}%
                  </span>
                )}
                {showMem && (
                  <span className="bb-item" title="Memory used / total">
                    <span className="bb-label">MEM</span> {statusInfo.memUsedGb}/{statusInfo.memTotalGb}GB
                  </span>
                )}
              </>
            )}
            {showLoginTime && (
              <span className="bb-item" title="Login time">
                <span className="bb-label">Login</span> {loginTimeStr(statusInfo.loginTime)}
              </span>
            )}
            {showDuration && (
              <span className="bb-item" title="Connected for">
                <span className="bb-label">Up</span> {duration(statusInfo.connectedSince)}
              </span>
            )}
            {!anyInfo && <span className="bb-item muted">Connected</span>}
          </>
        ) : (
          <span className="bb-item muted">Not connected</span>
        )}
      </div>
      {summaries.length > 0 && (
        <div className="bb-transfers" aria-label="Active file transfers">
          {summaries.map(s => {
            const pct = Math.round(s.percent);
            const dirLabel = s.direction === "download" ? "Download" : "Upload";
            const title = s.total > 0
              ? `${dirLabel}${s.count > 1 ? ` (${s.count} items)` : ""}: ${pct}% · ${fmtBytes(s.written)} / ${fmtBytes(s.total)}${s.speed > 0 ? ` · ${fmtSpeed(s.speed)}` : ""}`
              : `${dirLabel}${s.count > 1 ? ` (${s.count} items)` : ""}: ${s.waiting ? "queued" : "starting"}`;
            return (
              <span key={s.direction} className={`bb-transfer ${s.direction}`} title={title}>
                <span className="bb-transfer-arrow" aria-hidden="true">{s.direction === "download" ? "↓" : "↑"}</span>
                {s.count > 1 && <span className="bb-transfer-count" aria-label={`${s.count} transfers`}>{s.count}</span>}
                <span
                  className={`bb-transfer-track${s.total > 0 ? "" : " indeterminate"}`}
                  role="progressbar"
                  aria-label={`${dirLabel} progress`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={s.total > 0 ? pct : undefined}
                >
                  <span className="bb-transfer-fill" style={{ width: `${s.total > 0 ? s.percent : 35}%` }} />
                </span>
                <span className="bb-transfer-pct">{s.total > 0 ? `${pct}%` : "…"}</span>
                <span className="bb-transfer-speed">
                  {s.waiting ? "Queued" : s.speed > 0 ? fmtSpeed(s.speed) : "Starting…"}
                </span>
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}
