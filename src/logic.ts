/** Shared rules used by both connection dialogs and file operations. */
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

export function validateConnection(host: string, user: string, port: number, auth: string, key: string): string | null {
  if (!host.trim() || !user.trim()) return "Host and username are required";
  if (/[\s/]/.test(host.trim())) return "Enter a hostname or IP address";
  if (!Number.isInteger(port) || port < 1 || port > 65535) return "Port must be between 1 and 65535";
  if (auth === "key" && !key.trim()) return "Choose a private key file";
  return null;
}

export function validateFileName(name: string): string | null {
  return !name.trim() || name === "." || name === ".." || /[\/\x00-\x1f\x7f]/.test(name)
    ? "Enter a name without slashes or control characters" : null;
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
  return files.filter(file => !files.some(parent => parent !== file && parent.is_dir
    && file.path.startsWith(parent.path.replace(/\/+$/, "") + "/")));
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
