import React from "react";
import ReactDOM from "react-dom/client";
if (import.meta.env.DEV && !(window as any).__TAURI_INTERNALS__) await import("./tauriWebPreview");
import App from "./App";
import MobileApp from "./mobile/MobileApp";

/**
 * The iPhone build gets a dedicated touch UI. iPadOS 13+ reports a desktop
 * Safari UA, so treat touch-capable Macs as iPads too. The `?mobile=1`
 * override lets the desktop dev server preview the mobile layout.
 */
function prefersMobileUi(): boolean {
  try {
    const override = new URLSearchParams(window.location.search).get("mobile");
    if (override === "1") return true;
    if (override === "0") return false;
  } catch { /* ignore malformed URLs */ }
  const ua = navigator.userAgent || "";
  if (/iPhone|iPad|iPod/.test(ua)) return true;
  return /Macintosh/.test(ua) && navigator.maxTouchPoints > 1;
}

const Root = prefersMobileUi() ? MobileApp : App;

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>,
);
