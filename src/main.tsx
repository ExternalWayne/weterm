import React from "react";
import ReactDOM from "react-dom/client";
if (import.meta.env.DEV && !(window as any).__TAURI_INTERNALS__) await import("./tauriWebPreview");
import App from "./App";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
