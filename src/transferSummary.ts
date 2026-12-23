export type TransferDirection = "upload" | "download";

export interface TransferLike {
  id: string;
  direction: TransferDirection;
  status: string;
  written: number;
  total: number;
  speed: number;
}

export interface LiveProgressLike {
  written: number;
  total: number;
  speed: number;
}

export interface TransferSummary {
  direction: TransferDirection;
  count: number;
  written: number;
  total: number;
  speed: number;
  percent: number;
  waiting: boolean;
}

/**
 * Aggregate live progress for active uploads/downloads, one entry per
 * direction that currently has work. Completed, failed and cancelled items
 * are ignored. Live progressStore values win over the structural item.
 */
export function summarizeTransfers(
  transfers: readonly TransferLike[],
  live: Record<string, LiveProgressLike | undefined> = {},
): TransferSummary[] {
  const directions: TransferDirection[] = ["download", "upload"];
  return directions.flatMap(direction => {
    const items = transfers.filter(
      t => t.direction === direction && (t.status === "waiting" || t.status === "transferring"),
    );
    if (!items.length) return [];

    let written = 0;
    let total = 0;
    let speed = 0;
    let waiting = true;
    for (const item of items) {
      const progress = live[item.id];
      if (progress || item.status === "transferring") waiting = false;
      written += progress?.written ?? item.written ?? 0;
      total += progress?.total || item.total || 0;
      speed += waiting ? 0 : (progress?.speed ?? item.speed ?? 0);
    }
    const percent = total > 0 ? Math.min(100, (written / total) * 100) : 0;
    return [{
      direction,
      count: items.length,
      written,
      total,
      speed,
      percent,
      waiting,
    }];
  });
}
