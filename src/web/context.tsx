import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { ToastTone } from "./types.js";

export const NowContext = createContext<number>(0);

export function NowProvider({ children }: { children: ReactNode }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return <NowContext.Provider value={now}>{children}</NowContext.Provider>;
}

export interface DashboardActions {
  navigate: (href: string) => void;
  showToast: (message: string, tone?: ToastTone) => void;
  triggerRefresh: () => void;
}

export const DashboardActionsContext = createContext<DashboardActions>({
  navigate: () => {},
  showToast: () => {},
  triggerRefresh: () => {},
});

export function useNow(): number {
  return useContext(NowContext);
}

export function useDashboardActions(): DashboardActions {
  return useContext(DashboardActionsContext);
}
