export const linkModes = ["smart", "direct", "custom"] as const;
export type LinkMode = typeof linkModes[number];

export const modeNames: Record<LinkMode, string> = {
  smart: "智能连接",
  direct: "仅直连",
  custom: "自定义中继",
};

export const modeHelp: Record<LinkMode, string> = {
  smart: "优先 P2P 直连。直连失败时自动使用 n0 公共测试中继，网络恢复后再尝试直连。",
  direct: "仅使用 Mac 的直连地址，不使用中继。适合局域网或有可达 IP 的网络。无法直连时会断开。",
  custom: "优先 P2P 直连。需要中继时只使用下方指定的 iroh 服务，不使用 n0 公共发现。",
};

export interface LinkPath {
  transport: "direct" | "relay";
  rttMs: number | null;
}

// The selected QUIC path is shared by the Mac link's SSH and SFTP streams.
// This is phone-to-Mac RTT. It excludes the Mac-to-SSH server hop.
export function pathLabel(path: LinkPath | null, connected: boolean) {
  if (!connected) return "断开";
  if (!path || (path.transport !== "direct" && path.transport !== "relay")) return "正在检测路径…";
  const transport = path.transport === "direct" ? "P2P 直连" : "中继连接";
  const ms = path.rttMs;
  const latency = ms === null || !Number.isFinite(ms) || ms < 0 ? "测量中" : ms < 1 ? "<1 ms" : `${ms} ms`;
  return `${transport} · ${latency}`;
}

// A QR symbol's viewBox includes its quiet zone. Give every module an
// integer number of display pixels, including on non-Retina Mac displays.
export function qrDisplaySize(modules: number) {
  if (!Number.isInteger(modules) || modules < 1) return 240;
  return modules * Math.max(3, Math.round(232 / modules));
}
