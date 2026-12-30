import type { SessionConfig } from "./types";

// A PTY read can finish after the user confirms a close but before the native
// command returns. Track only the affected live sessions, never the host or a
// saved connection. A reconnect creates a fresh config even for the same IP.
const planned = new WeakSet<SessionConfig>();

export function expectTerminalClose(sessions: SessionConfig[]) {
  const added = sessions.filter(session => !planned.has(session));
  for (const session of added) planned.add(session);
  // A rejected mode change may leave the original connection running.
  return () => { for (const session of added) planned.delete(session); };
}

export function isTerminalClosing(session: SessionConfig) {
  return planned.has(session);
}
