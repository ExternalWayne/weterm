import { useCallback, useSyncExternalStore } from "react";
import { ArrowDown, ArrowUp, CheckCircle2, ChevronRight, CircleSlash, FolderOpen, X, AlertCircle } from "lucide-react";
import { progressStore } from "../progressStore";
import { pathBaseName } from "../platform";
import type { MobileTransfer } from "./types";

function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}

function fmtSpeed(s: number): string {
  if (!Number.isFinite(s) || s <= 0) return "";
  if (s < 1024) return `${Math.round(s)} B/s`;
  if (s < 1048576) return `${(s / 1024).toFixed(s < 10240 ? 1 : 0)} KB/s`;
  return `${(s / 1048576).toFixed(1)} MB/s`;
}

export default function MobileTransfers({
  transfers,
  onCancel,
  onClearFinished,
  onOpenDownloadsFolder,
}: {
  transfers: MobileTransfer[];
  onCancel: (id: string) => void;
  onClearFinished: () => void;
  onOpenDownloadsFolder?: () => void;
}) {
  const subscribe = useCallback((cb: () => void) => progressStore.subscribe(cb), []);
  const getSnapshot = useCallback(() => progressStore.getSnapshot(), []);
  const live = useSyncExternalStore(subscribe, getSnapshot);
  const finished = transfers.filter(t => !["waiting", "transferring"].includes(t.status));

  return (
    <div className="m-transfers">
      {onOpenDownloadsFolder && (
        <div className="m-transfers-downloads">
          <button
            type="button"
            className="m-downloads-row"
            onClick={onOpenDownloadsFolder}
            aria-label="Open Downloads folder"
          >
            <span className="m-downloads-icon"><FolderOpen size={20} /></span>
            <span className="m-downloads-text">
              <span className="m-downloads-title">Open Downloads Folder</span>
              <span className="m-downloads-subtitle">On My iPhone</span>
            </span>
            <ChevronRight size={18} className="m-chevron" aria-hidden="true" />
          </button>
        </div>
      )}
      {finished.length > 0 && (
        <div className="m-transfers-toolbar">
          <span>{finished.length} finished</span>
          <button className="m-link-btn" onClick={onClearFinished}>Clear finished</button>
        </div>
      )}
      {transfers.length === 0 ? (
        <div className="m-empty">
          <div className="m-empty-icon"><ArrowDown size={26} /></div>
          <h3>No transfers yet</h3>
          <p>Downloads and uploads from the Files tab show their progress here.</p>
        </div>
      ) : (
        <div className="m-card-list m-transfer-list">
          {[...transfers].reverse().map(t => {
            const p = live[t.id];
            const written = Math.max(p?.written ?? 0, t.written);
            const total = Math.max(p?.total ?? 0, t.total);
            const speed = p?.speed ?? t.speed;
            const active = t.status === "waiting" || t.status === "transferring";
            const pct = total > 0 ? Math.max(0, Math.min(100, Math.round((written / total) * 100))) : 0;
            const parts = t.name.split(" → ");
            const dst = parts[parts.length - 1] || t.name;
            const src = parts[0] || "";
            return (
              <div key={t.id} className={`m-transfer-item ${t.status}`}>
                <div className={`m-transfer-dir ${t.direction}`}>
                  {t.direction === "download" ? <ArrowDown size={18} /> : <ArrowUp size={18} />}
                </div>
                <div className="m-transfer-body">
                  <div className="m-transfer-title">{pathBaseName(dst)}</div>
                  <div className="m-transfer-src">{src}</div>
                  {active && (
                    <>
                      <div className="m-progress-track">
                        <div
                          className={`m-progress-fill ${total > 0 ? "" : "indeterminate"}`}
                          style={total > 0 ? { width: `${pct}%` } : undefined}
                        />
                      </div>
                      <div className="m-transfer-meta">
                        <span>{total > 0 ? `${fmtBytes(written)} / ${fmtBytes(total)} · ${pct}%` : t.status === "waiting" ? "Queued…" : "Starting…"}</span>
                        <span>{t.status === "transferring" ? fmtSpeed(speed) : ""}</span>
                      </div>
                    </>
                  )}
                  {t.status === "done" && (
                    <div className="m-transfer-meta done"><CheckCircle2 size={14} /> Complete{total > 0 ? ` · ${fmtBytes(total)}` : ""}</div>
                  )}
                  {t.status === "cancelled" && (
                    <div className="m-transfer-meta muted"><CircleSlash size={14} /> Cancelled</div>
                  )}
                  {t.status === "error" && (
                    <div className="m-transfer-meta error"><AlertCircle size={14} /> {t.error || "Transfer failed"}</div>
                  )}
                </div>
                {active && (
                  <button className="m-transfer-cancel" onClick={() => onCancel(t.id)} aria-label="Cancel transfer">
                    <X size={18} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
