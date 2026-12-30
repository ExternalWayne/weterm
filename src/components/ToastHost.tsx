import { useEffect, useSyncExternalStore } from "react";
import { AlertCircle, CheckCircle2 } from "lucide-react";
import { clearToast, toastStore } from "../toastStore";
import { SpringSurface, useLast } from "../ui/spring";

export default function ToastHost({ dismissAfter }: { dismissAfter?: number }) {
  const toast = useSyncExternalStore(toastStore.subscribe, toastStore.getSnapshot);
  useEffect(() => {
    if (!toast || !dismissAfter) return;
    const timer = window.setTimeout(() => {
      if (toastStore.getSnapshot() === toast) clearToast();
    }, dismissAfter);
    return () => window.clearTimeout(timer);
  }, [toast, dismissAfter]);
  const lastToast = useLast(toast);
  const kind = lastToast?.kind ?? "info";
  return (
    <SpringSurface
      show={!!toast}
      role={kind === "error" ? "alert" : "status"}
      className={`toast toast-${kind}`}
      onClick={clearToast}
      title="Click to dismiss"
    >
      {kind === "error" ? <AlertCircle size={15} /> : <CheckCircle2 size={15} />}
      {lastToast?.message}
    </SpringSurface>
  );
}
