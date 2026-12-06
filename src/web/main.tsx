import { createRoot } from "react-dom/client";
import { App } from "./App.js";

const rootEl = document.getElementById("root");
if (rootEl) {
  const hashMode = rootEl.dataset.hashMode === "1";
  createRoot(rootEl).render(<App hashMode={hashMode} />);
}
