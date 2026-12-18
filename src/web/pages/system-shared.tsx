import { useEffect, useRef, useState } from "react";
import { api } from "../api.js";
import type { SystemPayload } from "../types.js";

export interface SystemLoad {
  sys: SystemPayload | null;
  loadError: string | null;
}

/**
 * Shared /api/system fetch lifecycle for the three System pages:
 * request-sequence guard, document.title assignment, and loadError
 * state. `onLoaded` runs after each successful payload lands.
 */
export function useSystemPayload(
  title: string,
  refreshTick: number,
  onLoaded?: (sys: SystemPayload) => void,
  reloadTick = 0,
): SystemLoad {
  const [sys, setSys] = useState<SystemPayload | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const reqSeqRef = useRef(0);
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;

  useEffect(() => {
    document.title = title;
    const seq = ++reqSeqRef.current;
    let active = true;
    void api<SystemPayload>("/api/system")
      .then((res) => {
        if (!active || seq !== reqSeqRef.current) return;
        setSys(res);
        setLoadError(null);
        onLoadedRef.current?.(res);
      })
      .catch((e) => {
        if (!active || seq !== reqSeqRef.current) return;
        setLoadError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      active = false;
    };
  }, [refreshTick, reloadTick, title]);

  return { sys, loadError };
}

/** Loading / load-failed placeholder shared by the System pages. */
export function SystemLoading(load: SystemLoad) {
  if (load.loadError && load.sys === null) {
    return <p className="err">{`Load failed (${load.loadError}). Reload to try again.`}</p>;
  }
  if (load.sys === null) {
    return <p className="muted">Loading...</p>;
  }
  return null;
}
