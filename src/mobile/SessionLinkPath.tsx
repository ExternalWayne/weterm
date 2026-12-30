import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { pathLabel, type LinkPath } from "../linkMode";

// The home screen (and its catalog polling) is unmounted in a session.
// Only read transport state here, never reconnect an ended SSH session.
export default function SessionLinkPath({ desktopId }: { desktopId: string }) {
  const [label, setLabel] = useState("正在检测路径…");
  useEffect(() => {
    let stopped = false;
    let pending = false;
    let changed = false;
    const sample = async () => {
      if (document.hidden || pending || stopped) return;
      pending = true;
      const wake = changed;
      changed = false;
      try {
        const path = await invoke<LinkPath | null>("phone_link_path", { desktopId, wake });
        if (!stopped) setLabel(pathLabel(path, true));
      } catch {
        if (!stopped) setLabel("断开");
      } finally {
        pending = false;
      }
    };
    const resume = () => {
      if (!document.hidden) {
        changed = true;
        void sample();
      }
    };
    const timer = window.setInterval(sample, 2500);
    const close = listen("desktop-link-closed", () => void sample()).catch(() => undefined);
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("online", resume);
    void sample();
    return () => {
      stopped = true;
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("online", resume);
      window.clearInterval(timer);
      void close.then(unlisten => unlisten?.());
    };
  }, [desktopId]);

  return <span aria-label={`iPhone 到 Mac · ${label}`}>Mac · {label}</span>;
}
