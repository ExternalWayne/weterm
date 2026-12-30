import type { invoke } from "@tauri-apps/api/core";
import type { SavedConnection, SessionConfig } from "./types";
import { connectionKey } from "./logic.ts";

type Identity = Pick<SavedConnection, "username" | "host" | "port" | "authType" | "keyPath">;

export function canReuseSecret(saved: SavedConnection | null | undefined, next: Identity): boolean {
  return !!saved?.hasKeychainSecret && next.authType !== "agent"
    && connectionKey(saved) === connectionKey(next) && saved.authType === next.authType
    && (next.authType !== "key" || saved.keyPath === next.keyPath);
}

export function checkConnectionEdit(list: SavedConnection[], old: SavedConnection, next: Identity) {
  if (!list.some(item => connectionKey(item) === connectionKey(old))) {
    throw new Error("This connection was removed. Reopen the connection list.");
  }
  if (connectionKey(old) !== connectionKey(next) && list.some(item => connectionKey(item) === connectionKey(next))) {
    throw new Error("This connection already exists");
  }
}

function endpoint({ username, host, port }: Identity) {
  return { username, host, port };
}

// Serialize credential changes with the history write. In particular, a failed
// edit must leave the old endpoint and its credential available for reconnect.
export function createConnectionStore(
  call: typeof invoke,
  publish: (entries: SavedConnection[]) => void,
  warn: (message: string) => void,
) {
  let entries: SavedConnection[] | undefined;
  let queue = Promise.resolve();

  function enqueue(operation: (current: SavedConnection[]) => Promise<void>) {
    const pending = queue.then(async () => {
      if (!entries) {
        entries = await call<SavedConnection[]>("load_connections");
        publish(entries);
      }
      await operation(entries);
    });
    // A rejected save must reach its caller without blocking future writes or quit.
    queue = pending.catch(() => {});
    return pending;
  }

  async function persist(
    next: SavedConnection[], previous?: SavedConnection,
    credential?: { record: SavedConnection; password: string },
  ) {
    // A failed history write must never change the working Keychain item.
    // Publish only after both stores agree, restoring the previous metadata
    // if Keychain refuses an edit.
    await call("save_connections", { list: next });
    if (credential) {
      const { record, password } = credential;
      try {
        await call("keychain_save", { ...endpoint(record), password });
      } catch (error) {
        const restored = previous ? entries! : next.map(item =>
          item === record ? { ...item, hasKeychainSecret: false } : item);
        try {
          await call("save_connections", { list: restored });
        } catch (restoreError) {
          entries = undefined;
          throw new Error(`Keychain failed (${error}). Could not restore history: ${restoreError}`);
        }
        if (previous) throw error;
        next = restored;
        warn(`Connected, but password could not be saved: ${error}`);
      }
    }
    entries = next;
    publish(next);
    if (previous?.hasKeychainSecret && !next.some(item =>
      connectionKey(item) === connectionKey(previous) && item.hasKeychainSecret)) {
      await call("keychain_delete", endpoint(previous))
        .catch(error => warn(`Could not remove the old credential: ${error}`));
    }
  }

  return {
    load: () => enqueue(async () => {}),
    flush: () => queue,
    remember(config: SessionConfig, edited?: SavedConnection, usedSavedSecret = false) {
      return enqueue(async current => {
        if (edited) checkConnectionEdit(current, edited, config);
        const previousKey = connectionKey(edited ?? config);
        const previous = current.find(item => connectionKey(item) === previousKey);
        const keep = usedSavedSecret && canReuseSecret(previous, config);
        const password = !keep && config.authType !== "agent" ? config.password : undefined;
        // Only persist connection metadata. SessionConfig also contains the password.
        const record: SavedConnection = {
          ...endpoint(config), name: config.name, authType: config.authType,
          keyPath: config.authType === "key" ? config.keyPath : undefined,
          hasKeychainSecret: keep || !!password,
          group: config.group?.trim() || previous?.group,
          favorite: config.favorite ?? previous?.favorite,
          order: previous?.order, lastUsed: Date.now(),
        };
        await persist([record, ...current.filter(item => connectionKey(item) !== previousKey)], previous,
          password ? { record, password } : undefined);
      });
    },
    edit(old: SavedConnection, next: SavedConnection, password?: string) {
      return enqueue(async current => {
        checkConnectionEdit(current, old, next);
        const previous = current.find(item => connectionKey(item) === connectionKey(old))!;
        const keep = canReuseSecret(previous, next);
        if (next.authType === "password" && previous.hasKeychainSecret && !keep && !password) {
          throw new Error("Enter the password for the changed connection");
        }
        const save = next.authType !== "agent" && !!password;
        const record: SavedConnection = {
          ...endpoint(next), name: next.name, authType: next.authType,
          keyPath: next.authType === "key" ? next.keyPath : undefined,
          favorite: next.favorite, group: next.group, order: next.order, lastUsed: next.lastUsed,
          hasKeychainSecret: keep || save,
        };
        await persist(current.map(item => item === previous ? record : item), previous,
          save && password ? { record, password } : undefined);
      });
    },
    remove(saved: SavedConnection) {
      return enqueue(async current => {
        const key = connectionKey(saved);
        await persist(current.filter(item => connectionKey(item) !== key),
          current.find(item => connectionKey(item) === key));
      });
    },
    reorder(ordered: SavedConnection[]) {
      const order = new Map(ordered.map(item => [connectionKey(item), item.order]));
      return enqueue(current => persist(current.map(item => order.has(connectionKey(item))
        ? { ...item, order: order.get(connectionKey(item)) } : item)));
    },
  };
}
