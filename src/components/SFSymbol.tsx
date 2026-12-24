import { useEffect, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isMacLike } from "../platform";

const symbolCache = new Map<string, string>();
const symbolRequests = new Map<string, Promise<string>>();
// SF Symbols render natively only on macOS; other platforms skip the IPC
// round-trip (which would always fail) and show the Lucide fallback.
const SF_SYMBOLS_SUPPORTED = isMacLike();

interface Props {
  name: string;
  size?: number;
  fallback?: ReactNode;
  className?: string;
}

/** Native SF Symbol mask with a Lucide fallback for web preview and older hosts. */
export default function SFSymbol({ name, size = 16, fallback, className }: Props) {
  const cacheKey = `${name}:${size}`;
  const [data, setData] = useState(symbolCache.get(cacheKey) ?? "");

  useEffect(() => {
    if (!SF_SYMBOLS_SUPPORTED) return;
    let cancelled = false;
    if (symbolCache.has(cacheKey)) {
      setData(symbolCache.get(cacheKey)!);
      return () => { cancelled = true; };
    }
    let request = symbolRequests.get(cacheKey);
    if (!request) {
      request = invoke<string>("sf_symbol_png", { symbolName: name, pointSize: size })
        .then(value => {
          symbolCache.set(cacheKey, value);
          symbolRequests.delete(cacheKey);
          return value;
        })
        .catch(error => {
          symbolRequests.delete(cacheKey);
          throw error;
        });
      symbolRequests.set(cacheKey, request);
    }
    request.then(value => { if (!cancelled) setData(value); }).catch(() => {});
    return () => { cancelled = true; };
  }, [cacheKey, name, size]);

  if (!data) return <>{fallback}</>;
  const style: CSSProperties = {
    width: size,
    height: size,
    flex: "0 0 auto",
    display: "inline-block",
    backgroundColor: "currentColor",
    maskImage: `url("${data}")`,
    WebkitMaskImage: `url("${data}")`,
    maskRepeat: "no-repeat",
    WebkitMaskRepeat: "no-repeat",
    maskPosition: "center",
    WebkitMaskPosition: "center",
    maskSize: "contain",
    WebkitMaskSize: "contain",
  };
  return <span className={className ? `sf-symbol ${className}` : "sf-symbol"} style={style} aria-hidden="true" />;
}
