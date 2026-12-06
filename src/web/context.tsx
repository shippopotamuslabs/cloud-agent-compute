import { createContext, useContext } from "react";
import type { ToastTone } from "./types.js";

export const NowContext = createContext<number>(Date.now());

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
