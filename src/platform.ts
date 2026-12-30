/**
 * Platform detection and local-path helpers shared by all panels.
 *
 * Remote (SFTP) paths are always POSIX and keep "/" separators. Local paths
 * follow the host OS: Windows uses drive letters and "\" separators, while
 * macOS/Unix use "/" and "~". Every helper below works on BOTH separator
 * styles so Windows paths never break when they pass through the UI.
 */

export function isMacLike(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);
}

export function isWindowsLike(): boolean {
  if (typeof navigator === "undefined") return false;
  return !isMacLike() && /Win/.test(navigator.platform || navigator.userAgent);
}

/** Default monospaced stack shipped with the app on this platform. */
export function defaultMonoFontStack(): string {
  return isMacLike()
    ? "'SF Mono', 'Menlo', 'Monaco', 'Courier New', monospace"
    : "'Cascadia Code', 'Consolas', 'Courier New', monospace";
}

const WINDOWS_DRIVE_ROOT = /^[A-Za-z]:[\\/]?$/;

/** True when the path looks like a Windows local path (drive letter or backslash). */
export function isWindowsPath(path: string): boolean {
  if (path.startsWith("/") || path.startsWith("~/")) return false;
  return /^[A-Za-z]:$/.test(path.trim()) || /^[A-Za-z]:[\\/]/.test(path) || path.includes("\\");
}

function trimPathEnd(path: string) {
  return isWindowsPath(path) ? path.replace(/[\\/]+$/, "") : path.replace(/\/+$/, "");
}

function lastSeparator(path: string) {
  return isWindowsPath(path) ? Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) : path.lastIndexOf("/");
}

/** Base name of a local or remote path; understands both "/" and "\". */
export function pathBaseName(path: string): string {
  if (!path) return path;
  // A path that is only separators/drive-colon keeps its root form intact.
  if (path === "/" || WINDOWS_DRIVE_ROOT.test(path.trim()) || /^[A-Za-z]:[\\/]+$/.test(path)) return path;
  const trimmed = trimPathEnd(path);
  if (!trimmed) return path;
  if (WINDOWS_DRIVE_ROOT.test(trimmed)) return trimmed;
  const idx = lastSeparator(trimmed);
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

/**
 * Parent directory of a local path.
 * "C:\a\b" → "C:\a"  ·  "C:\a" → "C:\"  ·  "/a/b" → "/a"  ·  "/a" → "/"
 * "~\foo" → "~"  ·  "~/foo" → "~"  ·  "C:" (bare drive) → "C:" unchanged
 */
export function localParentPath(path: string): string {
  const trimmed = trimPathEnd(path);
  const idx = lastSeparator(trimmed);
  if (idx < 0) return path; // no separator: bare drive ("C:") or relative name
  if (/^[A-Za-z]:/.test(trimmed) && idx <= 2) return trimmed.slice(0, 3); // "C:\"
  if (idx === 0) return trimmed.slice(0, 1); // "/foo" → "/"
  return trimmed.slice(0, idx);
}

/**
 * Join a local directory path with child name(s), using the separator style
 * of the base path. "C:\Users" + "a" → "C:\Users\a"; "~/Desktop" + "a" →
 * "~/Desktop/a"; "C:" + "a" → "C:\a".
 */
export function joinLocalPath(dir: string, ...names: string[]): string {
  const trimmedDir = trimPathEnd(dir);
  const sep = isWindowsPath(dir) || /^[A-Za-z]:$/.test(trimmedDir) ? "\\" : "/";
  let result = trimmedDir;
  for (const raw of names) {
    const clean = sep === "/" ? raw.replace(/^\/+|\/+$/g, "") : raw.replace(/^[\\/]+|[\\/]+$/g, "");
    if (!clean) continue;
    if (!result) {
      // No base directory yet: keep the leading separator for POSIX roots.
      result = sep === "/" ? sep + clean : clean;
    } else if (result.endsWith(":")) {
      result = result + sep + clean; // "C:" → "C:\a"
    } else {
      result = result + sep + clean;
    }
  }
  return result;
}

/** True when the local path is a filesystem root: "/", "~" or "C:\"/"C:". */
export function isLocalRoot(path: string): boolean {
  if (path === "/" || path === "~") return true;
  return WINDOWS_DRIVE_ROOT.test(path.trim());
}

/** True when a file browser at `path` should show the ".." parent row. */
export function hasParentRow(path: string, isLocal: boolean): boolean {
  if (!isLocal) {
    // Remote paths are POSIX on Unix servers, but a Windows SSH server's
    // SFTP may report "C:\" drive roots — hide the parent row there too.
    return path !== "/" && !/^[A-Za-z]:[\\/]?$/.test(path.trim());
  }
  if (path === "/" || path === "~") return false;
  return !isLocalRoot(path);
}

/** Split a local path into parent + name for dropped/external files. */
export function splitLocalPath(path: string): { parent: string; name: string } | null {
  const trimmed = trimPathEnd(path);
  if (!trimmed || trimmed === "/" || WINDOWS_DRIVE_ROOT.test(trimmed)) return null;
  const idx = lastSeparator(trimmed);
  if (idx < 0) return null; // bare name without a directory
  const name = trimmed.slice(idx + 1);
  if (!name) return null;
  return { parent: localParentPath(trimmed), name };
}

/**
 * Convert a file:// URI from a drag-and-drop payload into a local path.
 * Handles "file:///C:/x", "file://localhost/...", and percent-encoding.
 */
export function fileUriToPath(uri: string): string {
  // iOS may already have converted the URL into a native path. Decoding
  // again changes literal percent escapes and even creates extra path parts.
  if (!/^file:\/\//i.test(uri)) return uri;
  let p = uri.replace(/^file:\/\/localhost(?=\/)/i, "").replace(/^file:\/\//i, "");
  try { p = decodeURIComponent(p); } catch { /* keep raw */ }
  // Windows URIs keep a leading slash: file:///C:/x → /C:/x → C:/x
  if (/^\/[A-Za-z]:[\\/]/.test(p)) p = p.slice(1);
  return p;
}
