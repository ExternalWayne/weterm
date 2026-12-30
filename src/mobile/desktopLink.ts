import { modeNames, pathLabel, type LinkMode, type LinkPath } from "../linkMode.ts";

export interface DesktopTarget {
  host: string;
  port: number;
  available: boolean | null;
}

export interface PhoneLink {
  desktopId: string | null;
  mode: LinkMode;
  relays: string[];
  directOnly: boolean;
  canRestrict: boolean;
  path: LinkPath | null;
  connected: boolean;
  connectionId: number | null;
  targets: DesktopTarget[];
  error: string | null;
}

// Replacing an endpoint intentionally closes the old QUIC connection. Avoid
// showing its old RTT or reporting a failed connection while the new one dials.
export type LinkTransition = LinkMode | "forget" | null;

export function linkDisplay(link: PhoneLink, transition: LinkTransition) {
  const current = link.directOnly ? "direct" : link.mode;
  if (transition === "forget") {
    return { mode: current, detail: "正在解除配对…", error: null };
  }
  const mode = transition ?? current;
  if (transition) {
    return { mode, detail: `正在切换到${modeNames[mode]}…`, error: null };
  }
  return { mode, detail: pathLabel(link.path, link.connected), error: link.error };
}

// A closed QUIC link overrides an older in-flight status reply. A reconnect
// to the same computer has a new connection ID, even if its IPs are identical.
export function applyLinkClose(link: PhoneLink | null, closed: number | null) {
  if (!link?.connected || closed === null || link.connectionId !== closed) return link;
  return { ...link, connected: false, connectionId: null, path: null, error: "电脑已断开。请确认 Mac 已联网且 WeTerm 已打开共享。" };
}

// iOS can insert a space after the dot when committing text from an IME.
// Each pairing code is a base64url token and never contains formatting whitespace.
export function pairingInput(value: string) {
  return value.replace(/\s+/g, "");
}

export function formatAddress({ host, port }: Pick<DesktopTarget, "host" | "port">) {
  return host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
}

export function targetStatus(link: PhoneLink, target: DesktopTarget) {
  if (!link.desktopId || !link.connected || target.available === false) return "断开";
  return target.available ? "可连接" : "检查中";
}

export function nextRefreshMs(link: PhoneLink) {
  if (!link.connected) return 10000;
  if (link.targets.some(target => target.available === null)) return 1800;
  return link.path?.transport === "direct" ? 4500 : 2500;
}
