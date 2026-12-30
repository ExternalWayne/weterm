/* Browser-only preview shim for the Tauri IPC layer.
   In a real Weterm window __TAURI_INTERNALS__ is provided by Tauri,
   so this module is a no-op there and only makes `vite dev` previewable. */
const tauri = (window as any).__TAURI_INTERNALS__;
if (!tauri) {
  document.title = "Weterm — UI preview (simulated data)";
  const callbacks = new Map<number, (...args: unknown[]) => void>();
  const listeners = new Map<string, Set<number>>();
  let callbackId = 0;

  const sampleFiles = [
    { name: "Projects", path: "/Users/demo/Desktop/Projects", is_dir: true, size: 0, permissions: "drwxr-xr-x", modified: "Aug 12 09:41", owner: "demo  staff", group: "staff" },
    { name: "Screenshots", path: "/Users/demo/Desktop/Screenshots", is_dir: true, size: 0, permissions: "drwxr-xr-x", modified: "Aug 11 18:02", owner: "demo  staff", group: "staff" },
    { name: "release-notes.md", path: "/Users/demo/Desktop/release-notes.md", is_dir: false, size: 24576, permissions: "-rw-r--r--", modified: "Aug 12 10:15", owner: "demo  staff", group: "staff" },
    { name: "deploy.sh", path: "/Users/demo/Desktop/deploy.sh", is_dir: false, size: 1320, permissions: "-rwxr-xr-x", modified: "Aug 10 22:47", owner: "demo  staff", group: "staff" },
    { name: "backup.tar.gz", path: "/Users/demo/Desktop/backup.tar.gz", is_dir: false, size: 18874368, permissions: "-rw-r--r--", modified: "Aug 08 16:30", owner: "demo  staff", group: "staff" },
  ];

  const defaultSettings = {
    showCommandsTab: true,
    showTasksTab: true,
    maxSavedEntries: 10000,
    maxDisplayEntries: 50,
    showCpu: true,
    showMem: true,
    showLoginTime: true,
    showDuration: true,
    statusStyle: "text",
    theme: "light",
    fontFamily: "system-ui",
    uiFontFamily: "system-ui",
    terminalFontFamily: "'SF Mono', 'Menlo', 'Cascadia Code', 'Consolas', monospace",
    notepadFontFamily: "'SF Mono', 'Menlo', 'Cascadia Code', 'Consolas', monospace",
    terminalFontSize: 13,
    uiFontSize: 13,
    notepadFontSize: 11,
    showFileMeta: true,
    showFilePermissions: true,
    showFileOwner: true,
    showFileModified: true,
    showFileSize: true,
    showNotepadTab: true,
    notepadSavePath: "~/.weterm/notepad",
    activitySavePath: "~/.weterm/activity",
    showMonitorTab: false,
    monitorRefreshMs: 5000,
    monitorCpuAlert: 0,
    monitorMemAlert: 0,
    monitorAlertStreak: 3,
    terminalBgColor: "#000000",
    terminalFgColor: "#f5f5f7",
  };

  // Browser-only in-memory state so preview can exercise terminal I/O and recordings.
  const terminalBuffers = new Map<string, string>();
  const recordings = new Map<string, Record<string, unknown>>();

  const invoke = async (cmd: string, args?: Record<string, unknown>) => {
    switch (cmd) {
      case "get_home_dir":
        return "/Users/demo";
      case "get_default_local_dir":
        return "/Users/demo/Desktop";
      case "desktop_link_status":
        return { running: false, online: false, connected: false, peerId: null, count: 1, mode: "smart", path: null, relays: [] };
      case "phone_link_status":
        return { desktopId: null, mode: "smart", relays: [], directOnly: false, canRestrict: false, path: null, connectionId: null, connected: false, targets: [], error: null };
      case "phone_link_path":
      case "phone_link_restrict":
      case "scan_desktop_code":
      case "phone_link_preview":
      case "phone_link_pair":
      case "desktop_link_invite":
      case "desktop_link_control":
        throw new Error("电脑配对仅在 WeTerm 原生应用中可用。");
      case "ssh_probe_host_key":
        return {
          known: false,
          challengeId: "preview-host-key",
          host: String(args?.host ?? "example.com"),
          port: Number(args?.port ?? 22),
          keyType: "ssh-ed25519",
          fingerprint: "SHA256:7fP3vQm2nK8sR1xT4uY6wZ9aB2cD5eF7gH1jK3mN5pQ",
        };
      case "ssh_confirm_host_key":
        return null;
      case "ssh_connect":
        return "/Users/demo";
      case "keychain_get":
        return "preview-password";
      case "keychain_save":
      case "keychain_delete":
        return null;
      case "ssh_disconnect":
        terminalBuffers.delete(String(args?.id ?? ""));
        return null;
      case "ssh_terminal_write": {
        const id = String(args?.id ?? "");
        const data = String(args?.data ?? "").replace(/\r/g, "\r\n");
        terminalBuffers.set(id, (terminalBuffers.get(id) ?? "") + data);
        return null;
      }
      case "ssh_terminal_read": {
        const id = String(args?.id ?? "");
        const out = terminalBuffers.get(id) ?? "";
        terminalBuffers.set(id, "");
        return out;
      }
      case "ssh_terminal_resize":
      case "ssh_execute":
        return null;
      case "load_connections":
        return [
          { name: "Web Server", host: "example.com", port: 22, username: "root", authType: "password", hasKeychainSecret: true },
          { name: "Home NAS", host: "192.168.1.8", port: 22, username: "admin", authType: "key", keyPath: "~/.ssh/id_rsa" },
        ];
      case "load_settings":
        return { ...defaultSettings };
      case "load_custom_commands":
        return [
          { id: "cmd-1", name: "Deploy", command: "./deploy.sh" },
          { id: "cmd-2", name: "Disk", command: "df -h" },
        ];
      case "sftp_list_files": {
        const path = String(args?.path ?? "/").replace(/\/+$/, "") || "/";
        return sampleFiles.map(f => ({ ...f, path: `${path === "/" ? "" : path}/${f.name}` }));
      }
      case "local_list_files": {
        // Return children of the requested directory, never the parent itself.
        // Reusing the root rows here made expanding Projects recurse forever.
        const path = String(args?.path ?? "~/Desktop").replace(/^~(?=\/|$)/, "/Users/demo").replace(/\/+$/, "");
        if (path.endsWith("/Projects")) {
          return [
            { ...sampleFiles[2], name: "README.md", path: `${path}/README.md` },
            { ...sampleFiles[3], name: "jsesc", path: `${path}/jsesc`, permissions: "lrwxr-xr-x", size: 18 },
            { ...sampleFiles[2], name: "项目说明 — a long document name.md", path: `${path}/项目说明 — a long document name.md` },
          ];
        }
        if (["/Users/demo", "/Users/demo/Desktop"].includes(path)) {
          return sampleFiles.map(f => ({ ...f, path: `${path}/${f.name}` }));
        }
        return [];
      }
      case "list_notepad_files":
        return [{ name: "notes.txt", size: 240, modified: "Aug 12 09:12" }];
      case "load_notepad":
        return "Welcome to Weterm.\n\nNotes autosave to your notepad folder.";
      case "save_recording": {
        const rec = args as Record<string, unknown> | undefined;
        const id = String(rec?.id ?? `rec_${Date.now()}`);
        const startedAt = Number(rec?.startedAt ?? Date.now());
        recordings.set(id, {
          id,
          name: rec?.name ?? "Recording",
          session: rec?.session ?? "local",
          started_at: startedAt,
          events: rec?.events ?? [],
        });
        return null;
      }
      case "list_recordings":
        return [...recordings.values()]
          .map(r => {
            const events = (r.events ?? []) as unknown[];
            return {
              id: r.id,
              name: r.name,
              session: r.session,
              started_at: r.started_at,
              event_count: events.length,
              size_bytes: JSON.stringify(r).length,
            };
          })
          .sort((a, b) => Number(b.started_at) - Number(a.started_at));
      case "load_recording":
        return recordings.get(String(args?.id ?? "")) ?? null;
      case "delete_recording":
        recordings.delete(String(args?.id ?? ""));
        return null;
      case "plugin:event|listen": {
        const event = String(args?.event ?? "");
        const handler = Number(args?.handler ?? 0);
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)!.add(handler);
        return handler;
      }
      case "plugin:event|unlisten": {
        listeners.get(String(args?.event ?? ""))?.delete(Number(args?.eventId ?? 0));
        return null;
      }
      case "plugin:dialog|message":
        return (args?.buttons as { OkCancelCustom?: string[] } | undefined)?.OkCancelCustom?.[0] ?? "Yes";
      case "plugin:dialog|save":
      case "plugin:dialog|open":
        return null;
      case "load_activity_history":
        return [];
      case "sftp_read_file":
        return "#!/bin/sh\necho \"Hello from Weterm preview\"\n";
      case "sftp_upload":
      case "sftp_upload_dir":
      case "sftp_download":
      case "sftp_download_dir": {
        // Simulate a transfer so the Transfers tab can be previewed.
        const tid = String(args?.transferId ?? "");
        const isUpload = cmd.startsWith("sftp_upload");
        const total = 4_500_000;
        let written = 0;
        const emit = (event: string, payload: unknown) => {
          const handlers = listeners.get(event);
          if (!handlers) return;
          for (const id of [...handlers]) callbacks.get(id)?.({ event, id, payload });
        };
        const timer = setInterval(() => {
          written = Math.min(total, written + 650_000);
          if (written >= total) {
            clearInterval(timer);
            emit("transfer-complete", { id: tid, success: true, error: "" });
          } else {
            emit("transfer-progress", {
              id: tid,
              name: isUpload ? "upload" : "download",
              direction: isUpload ? "upload" : "download",
              written, total, speed: 1_300_000, eta: Math.round((total - written) / 1_300_000),
              status: "transferring",
            });
          }
        }, 450);
        return null;
      }
      case "import_key_file":
        return String(args?.source ?? "");
      case "save_connections":
      case "save_settings":
      case "save_activity_history":
      case "save_custom_commands":
      case "save_notepad":
      case "delete_notepad_file":
      case "local_create_dir":
      case "local_delete":
      case "local_rename":
      case "sftp_create_dir":
      case "sftp_delete":
      case "sftp_rename":
      case "sftp_write_file":
      case "clear_known_hosts":
        return null;
      default:
        throw new Error(`UI preview does not implement ${cmd}; use the desktop build for this action`);
    }
  };

  (window as any).__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label: "main" },
      currentWebview: { label: "main", windowLabel: "main" },
    },
    invoke,
    unregisterCallback: (id: number) => callbacks.delete(id),
    unregisterListener: (id: number) => callbacks.delete(id),
    transformCallback: (cb: (...args: unknown[]) => void) => {
      const id = ++callbackId;
      callbacks.set(id, cb);
      return id;
    },
  };
  (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    register: () => {},
    unregisterListener: () => {},
  };
  // Dev-preview helper for exercising event-driven UI (e.g. transfer bars).
  (window as any).__wetermPreviewEmit = (event: string, payload: unknown) => {
    const handlers = listeners.get(event);
    if (!handlers) return;
    for (const id of [...handlers]) callbacks.get(id)?.({ event, id, payload });
  };
}
