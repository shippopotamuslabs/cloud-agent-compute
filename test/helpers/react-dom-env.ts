import { Window } from "happy-dom";

export interface MockEventSourceInstance {
  url: string;
  readyState: number;
  onopen: ((ev?: unknown) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: string }) => void) | null;
  close: () => void;
}

export type RtlModule = typeof import("@testing-library/react");

export interface DomTestEnv {
  win: Window;
  eventSources: MockEventSourceInstance[];
  copiedTexts: string[];
  render: RtlModule["render"];
  fireEvent: RtlModule["fireEvent"];
  act: RtlModule["act"];
  emitSseMessage: (payload?: unknown) => void;
  setUrl: (path: string) => void;
  flush: (waitMs?: number) => Promise<void>;
  cleanup: () => Promise<void>;
}

const GLOBAL_KEYS = [
  "window",
  "document",
  "location",
  "history",
  "navigator",
  "localStorage",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLTextAreaElement",
  "HTMLSelectElement",
  "HTMLAnchorElement",
  "Event",
  "KeyboardEvent",
  "MouseEvent",
  "Node",
  "fetch",
  "EventSource",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

export async function setupReactDomEnv(opts: {
  initialUrl?: string;
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response | { ok: boolean; status?: number; json: () => Promise<unknown> }>;
  clipboardFail?: boolean;
}): Promise<DomTestEnv> {
  const win = new Window({ url: opts.initialUrl ?? "http://localhost/" });
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of GLOBAL_KEYS) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const eventSources: MockEventSourceInstance[] = [];
  const copiedTexts: string[] = [];

  class MockEventSource implements MockEventSourceInstance {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    url: string;
    readyState = 1;
    onopen: ((ev?: unknown) => void) | null = null;
    onerror: ((ev?: unknown) => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    constructor(url: string) {
      this.url = url;
      eventSources.push(this);
    }
    close() {
      this.readyState = 2;
    }
  }

  const navProxy = new Proxy(win.navigator, {
    get(target, prop) {
      if (prop === "clipboard") {
        return {
          writeText: async (text: string) => {
            if (opts.clipboardFail) throw new Error("clipboard denied");
            copiedTexts.push(text);
          },
        };
      }
      const val = Reflect.get(target, prop);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });

  const assignments: Record<string, unknown> = {
    window: win,
    document: win.document,
    location: win.location,
    history: win.history,
    navigator: navProxy,
    localStorage: win.localStorage,
    HTMLElement: win.HTMLElement,
    HTMLInputElement: win.HTMLInputElement,
    HTMLTextAreaElement: win.HTMLTextAreaElement,
    HTMLSelectElement: win.HTMLSelectElement,
    HTMLAnchorElement: win.HTMLAnchorElement,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    MouseEvent: win.MouseEvent,
    Node: win.Node,
    fetch: opts.fetchImpl,
    EventSource: MockEventSource,
    IS_REACT_ACT_ENVIRONMENT: true,
  };

  for (const [key, val] of Object.entries(assignments)) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: val,
    });
  }

  const rtl = await import("@testing-library/react");

  const setUrl = (path: string) => {
    win.history.replaceState(null, "", path);
  };

  const flush = async (waitMs = 15) => {
    await rtl.act(async () => {
      for (let i = 0; i < 6; i++) await Promise.resolve();
      await new Promise((r) => setTimeout(r, waitMs));
      for (let i = 0; i < 6; i++) await Promise.resolve();
    });
  };

  const emitSseMessage = (payload: unknown = { type: "session.state_changed" }) => {
    const data = JSON.stringify(payload);
    for (const es of eventSources) {
      if (es.readyState !== 2 && es.onmessage) {
        es.onmessage({ data });
      }
    }
  };

  const cleanup = async () => {
    rtl.cleanup();
    await win.happyDOM.close();
    for (const key of GLOBAL_KEYS) {
      const desc = saved.get(key);
      if (desc) {
        Object.defineProperty(globalThis, key, desc);
      } else {
        delete (globalThis as Record<string, unknown>)[key];
      }
    }
  };

  return {
    win,
    eventSources,
    copiedTexts,
    render: rtl.render,
    fireEvent: rtl.fireEvent,
    act: rtl.act,
    emitSseMessage,
    setUrl,
    flush,
    cleanup,
  };
}
