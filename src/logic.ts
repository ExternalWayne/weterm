/** Shared rules used by both connection dialogs and file operations. */
export function createId(source: Pick<Crypto, "getRandomValues"> & Partial<Pick<Crypto, "randomUUID">> = crypto): string {
  if (source.randomUUID) return source.randomUUID();
  // Older iOS 15 WebViews expose getRandomValues but not randomUUID.
  const bytes = source.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return Array.from(bytes, (byte, i) => ([4, 6, 8, 10].includes(i) ? "-" : "")
    + byte.toString(16).padStart(2, "0")).join("");
}

export function connectionKey(c: { username: string; host: string; port: number }): string {
  return JSON.stringify([c.username, c.host, c.port]);
}

export function parseQuickConnection(raw: string) {
  const text = raw.trim().replace(/^ssh:\/\//i, "");
  const at = text.lastIndexOf("@");
  const user = at < 0 ? "" : text.slice(0, at);
  const address = at < 0 ? text : text.slice(at + 1);
  const bracketed = address.match(/^\[([^\]]+)\](?::(\d+))?$/);
  const simple = address.match(/^([^:]+)(?::(\d+))?$/);
  const match = bracketed ?? simple;
  const host = match ? match[1] : address;
  const port = match?.[2] ? Number(match[2]) : 22;
  if (host.includes(":")) { try { new URL(`http://[${host}]/`); } catch { throw new Error("Invalid IPv6 address; use user@[IPv6]:port"); } }
  if (!user || /[\s@]/.test(user) || !host || (!match && !/^[0-9a-f:]+$/i.test(address)) || /[\s/\[\]]/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Use user@host:port (port 1–65535), or user@[IPv6]:port");
  }
  return { user, host, port };
}

function isValidIPv6(host: string): boolean {
  if (!host.includes(":")) return false;
  try {
    new URL(`http://[${host}]/`);
    return true;
  } catch {
    return false;
  }
}

function isValidHost(host: string): boolean {
  if (!host || host.length > 253) return false;
  if (host.includes(":")) return isValidIPv6(host);
  if (host.startsWith(".") || host.endsWith(".") || host.includes("..")) return false;
  const labels = host.split(".");
  if (labels.every(label => /^\d+$/.test(label))) {
    return labels.length === 4 && labels.every(label => {
      const n = Number(label);
      return n >= 0 && n <= 255 && String(n) === label;
    });
  }
  return labels.every(label => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label));
}

export function normalizeHost(host: string): string {
  const trimmed = host.trim();
  return trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
}

export function validateConnection(host: string, user: string, port: number, auth: string, key: string): string | null {
  const trimmedHost = host.trim();
  if (!trimmedHost || !user.trim()) return "Host and username are required";
  if (/[\s/]/.test(trimmedHost)) return "Enter a hostname or IP address";
  if (!isValidHost(normalizeHost(trimmedHost))) return "Enter a valid hostname or IP address";
  if (!Number.isInteger(port) || port < 1 || port > 65535) return "Port must be between 1 and 65535";
  if (auth === "key" && !key.trim()) return "Choose a private key file";
  return null;
}

const RESERVED_FILE_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

export function validateFileName(name: string): string | null {
  const trimmed = name.trim();
  return !trimmed || name === "." || name === ".." || /[\/\x00-\x1f\x7f]/.test(name) || RESERVED_FILE_NAMES.test(trimmed)
    ? "Enter a name without slashes, control characters, or reserved names" : null;
}

/** True when a file browser at `path` should show the ".." parent row. */
export function hasParentRow(path: string, isLocal: boolean): boolean {
  if (!isLocal) {
    // Remote paths are POSIX on Unix servers, but a Windows SSH server's
    // SFTP may report "C:\" drive roots — hide the parent row there too.
    return path !== "/" && !/^[A-Za-z]:[\\/]?$/.test(path.trim());
  }
  if (path === "/" || path === "~") return false;
  if (/^[A-Za-z]:[\\/]?$/.test(path.trim())) return false; // drive root
  return true;
}

/**
 * Stricter validation for local file names. Remote POSIX names may legally
 * contain ":" or trailing spaces/dots, so those stay allowed by
 * validateFileName; Windows local names may not. Reserved device names are
 * already rejected above (harmless on macOS, correct on Windows).
 */
export function validateLocalFileName(name: string): string | null {
  const base = validateFileName(name);
  if (base) return base;
  if (/[\\<>:"|?*]/.test(name)) return "A local file name cannot contain \\ / : * ? \" < > |";
  if (/[\s.]$/.test(name)) return "A local file name cannot end with a space or period";
  return null;
}

export function uniqueFileName(name: string, existing: Set<string>, isDir = false): string {
  if (!existing.has(name)) { existing.add(name); return name; }
  const dot = isDir ? -1 : name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  let n = 1;
  while (existing.has(`${base} (${n})${ext}`)) n++;
  const result = `${base} (${n})${ext}`;
  existing.add(result);
  return result;
}

export function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

export function topLevelSelection<T extends { path: string; is_dir: boolean }>(files: T[]): T[] {
  return files.filter(file => !files.some(parent => {
    if (parent === file || !parent.is_dir) return false;
    const base = parent.path.replace(/[\\/]+$/, "");
    if (!base) return false;
    // Accept either separator style so Windows local paths nest correctly.
    return file.path.startsWith(base + "/") || file.path.startsWith(base + "\\");
  }));
}

export type FileSortKey = "name" | "permissions" | "owner" | "modified" | "size";
export interface FileSortState { key: FileSortKey; direction: "asc" | "desc" }

function parseFileModified(value: string): number {
  if (!value || value === "--") return NaN;
  const normalized = value.includes(" UTC")
    ? value.replace(" UTC", "Z").replace(" ", "T")
    : value;
  return Date.parse(normalized);
}

export function sortFileEntries<T extends {
  name: string; is_dir: boolean; size: number; permissions: string; owner: string; modified: string;
}>(entries: T[], sort: FileSortState): T[] {
  const direction = sort.direction === "desc" ? -1 : 1;
  return [...entries].sort((a, b) => {
    // Keep folders first and dotfiles after normal entries; sort within each group.
    if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
    const aHidden = a.name.startsWith(".");
    const bHidden = b.name.startsWith(".");
    if (aHidden !== bHidden) return aHidden ? 1 : -1;

    let diff = 0;
    if (sort.key === "modified") {
      const at = parseFileModified(a.modified);
      const bt = parseFileModified(b.modified);
      const aMissing = Number.isNaN(at);
      const bMissing = Number.isNaN(bt);
      if (aMissing !== bMissing) return aMissing ? 1 : -1;
      if (!aMissing) diff = at - bt;
    } else if (sort.key === "size") {
      diff = a.size - b.size;
    } else if (sort.key === "permissions") {
      diff = a.permissions.localeCompare(b.permissions);
    } else if (sort.key === "owner") {
      diff = a.owner.localeCompare(b.owner, undefined, { numeric: true });
    } else {
      diff = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    }
    if (diff === 0) return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    return diff * direction;
  });
}

export const COLOR_KEYS = ["--bg", "--bg2", "--bg3", "--hover", "--fg", "--fg2", "--fg3", "--bd", "--ac", "--ac2", "--red", "--grn", "--ylw"];
export function parseTheme(raw: string): Record<string, string> {
  const obj: unknown = JSON.parse(raw);
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("Expected a color palette object");
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (COLOR_KEYS.includes(key) && typeof value === "string" && /^#[\da-f]{6}$/i.test(value.trim())) clean[key] = value.trim();
  }
  if (!Object.keys(clean).length) throw new Error("Use supported theme variables and six-digit hex colors");
  return clean;
}
