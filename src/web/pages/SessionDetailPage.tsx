import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import {
  commonStripPrefix,
  displayDirFor,
  fileCategory,
  fileGroupKey,
  filterEvents,
  filterFiles,
  filterMessages,
  filterProcesses,
  filterToolCalls,
  buildSessionViewSearch,
  formatLocalTime,
  formatRelativeTime,
  isFinishedStatus,
  isZombieSession,
  parseSessionViewFromSearch,
  processStatusKind,
  splitFilePath,
  type ParsedSessionView,
  type SessionViewTab,
} from "../../dashboard-format.js";
import { parseUnifiedDiff, type ParsedDiffFile } from "../../dashboard-diff.js";
import { api } from "../api.js";
import { CopyButton } from "../components/CopyButton.js";
import { InlineConfirm } from "../components/InlineConfirm.js";
import { StatusBadge } from "../components/StatusBadge.js";
import { NoteComposer } from "../components/NoteComposer.js";
import { EventRow, ProcessRow, ToolCallRow } from "../components/SessionDetailRows.js";
import { ListTimestamp, TimeDisplay } from "../components/TimeDisplay.js";
import { useDashboardActions, useNow } from "../context.js";
import type { SessionDetail, SessionEventRow, ToolCallFilterState } from "../types.js";

const DIFF_STATUS_WORD: Record<ParsedDiffFile["status"], string> = {
  added: "Added",
  deleted: "Deleted",
  modified: "Modified",
};

/** One Files-tab row: a parsed diff file merged with its write/edit tool-call stats, or a fallback group when no diff was recorded. */
interface FileWorkbenchRow {
  path: string;
  oldPath?: string;
  diffFile?: ParsedDiffFile;
  edits: number;
  mostRecent: string | null;
  calls: Array<{ tool: string; started_at: string; call_id?: string }>;
}

type ProcStatusFilter = "all" | "running" | "failed" | "exited";

function isValidTcStatus(v: string | undefined): v is ToolCallFilterState["status"] {
  return v === "all" || v === "failed" || v === "running";
}
function isValidTcType(v: string | undefined): v is ToolTypeFilter {
  return v === "all" || v === "exec" || v === "edit" || v === "process";
}
function isValidProcStatus(v: string | undefined): v is ProcStatusFilter {
  return v === "all" || v === "running" || v === "failed" || v === "exited";
}

interface SessionFilterSnapshot {
  tcQuery: string;
  tcStatus: string;
  tcType: string;
  evQuery: string;
  evTypes: string[] | null;
  msgQuery: string;
  fileQuery: string;
  procQuery: string;
  procStatus: string;
}

function serializeForTab(
  tab: WorkbenchTab,
  snap: SessionFilterSnapshot,
  focus?: string,
): { tab: SessionViewTab; q?: string; status?: string; type?: string; focus?: string } {
  const base: { tab: SessionViewTab; q?: string; status?: string; type?: string; focus?: string } = { tab };
  if (tab === "toolcalls") {
    if (snap.tcQuery) base.q = snap.tcQuery;
    if (snap.tcStatus !== "all") base.status = snap.tcStatus;
    if (snap.tcType !== "all") base.type = snap.tcType;
  } else if (tab === "events") {
    if (snap.evQuery) base.q = snap.evQuery;
    if (snap.evTypes !== null) base.type = snap.evTypes.join(",");
  } else if (tab === "messages") {
    if (snap.msgQuery) base.q = snap.msgQuery;
  } else if (tab === "files") {
    if (snap.fileQuery) base.q = snap.fileQuery;
  } else if (tab === "processes") {
    if (snap.procQuery) base.q = snap.procQuery;
    if (snap.procStatus !== "all") base.status = snap.procStatus;
  }
  if (focus) base.focus = focus;
  return base;
}

/** Compact wall-clock runtime from two timestamps already carried by state. */
function formatRuntime(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const units: Array<[number, string]> = [
    [86400, "d"],
    [3600, "h"],
    [60, "m"],
    [1, "s"],
  ];
  const parts: string[] = [];
  let rest = totalSec;
  for (const [size, suffix] of units) {
    const value = Math.floor(rest / size);
    if (value > 0) {
      parts.push(`${value}${suffix}`);
      rest -= value * size;
      if (parts.length === 2) break;
    }
  }
  return parts.length ? parts.join(" ") : "0s";
}

type WorkbenchTab = "toolcalls" | "events" | "messages" | "files" | "processes" | "notes";

const DETAIL_RAIL_WIDTH_KEY = "cac_detail_rail_width";
const DETAIL_RAIL_COLLAPSED_KEY = "cac_detail_rail_collapsed";
const DETAIL_RAIL_WIDTH_MIN = 240;
const DETAIL_RAIL_WIDTH_MAX = 520;
const DETAIL_RAIL_WIDTH_DEFAULT = 320;

function clampDetailRailWidth(value: number): number {
  return Math.min(DETAIL_RAIL_WIDTH_MAX, Math.max(DETAIL_RAIL_WIDTH_MIN, Math.round(value)));
}

function readDetailRailWidth(): number {
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(DETAIL_RAIL_WIDTH_KEY);
      if (raw !== null) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed >= DETAIL_RAIL_WIDTH_MIN && parsed <= DETAIL_RAIL_WIDTH_MAX) {
          return Math.round(parsed);
        }
      }
    }
  } catch {
    // ignore storage errors
  }
  return DETAIL_RAIL_WIDTH_DEFAULT;
}

function readDetailRailCollapsed(): boolean {
  try {
    if (typeof localStorage !== "undefined") {
      return localStorage.getItem(DETAIL_RAIL_COLLAPSED_KEY) === "1";
    }
  } catch {
    // ignore storage errors
  }
  return false;
}

function writeDetailRailWidth(width: number): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(DETAIL_RAIL_WIDTH_KEY, String(width));
  } catch {
    // ignore storage errors
  }
}

function writeDetailRailCollapsed(collapsed: boolean): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(DETAIL_RAIL_COLLAPSED_KEY, collapsed ? "1" : "0");
    }
  } catch {
    // ignore storage errors
  }
}


/** Message card timestamp: relative hint, short absolute date past 30 days. */
function MessageTimestamp({ iso }: { iso: string }) {
  const now = useNow();
  const text = formatRelativeTime(iso, now || undefined) || formatLocalTime(iso);
  return (
    <time dateTime={iso} title={iso} className="msg-card-time">
      {text}
    </time>
  );
}

function WbToolbarIcon({ children, filled }: { children: ReactNode; filled?: boolean }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

function SortIcon() {
  return (
    <WbToolbarIcon>
      <path d="M7 20V7" />
      <path d="M4 10l3-3 3 3" />
      <path d="M17 4v13" />
      <path d="M14 14l3 3 3-3" />
    </WbToolbarIcon>
  );
}

function FunnelIcon() {
  return (
    <WbToolbarIcon>
      <path d="M4 5h16l-6 7v5l-4 2v-7L4 5z" />
    </WbToolbarIcon>
  );
}

function FailedIcon() {
  return (
    <WbToolbarIcon>
      <circle cx="12" cy="12" r="8" />
      <path d="M9 9l6 6" />
      <path d="M15 9l-6 6" />
    </WbToolbarIcon>
  );
}

function PlayIcon() {
  return (
    <WbToolbarIcon filled>
      <path d="M8 5l11 7-11 7z" stroke="none" />
    </WbToolbarIcon>
  );
}

function TerminalIcon() {
  return (
    <WbToolbarIcon>
      <path d="M5 7l5 5-5 5" />
      <path d="M12 17h7" />
    </WbToolbarIcon>
  );
}

function PencilIcon() {
  return (
    <WbToolbarIcon>
      <path d="M4 20l1-4L16.5 4.5a2.12 2.12 0 013 3L8 19l-4 1z" />
      <path d="M14.5 6.5l3 3" />
    </WbToolbarIcon>
  );
}

function RefreshIcon() {
  return (
    <WbToolbarIcon>
      <path d="M20 12a8 8 0 11-2.34-5.66" />
      <path d="M20 3v4h-4" />
    </WbToolbarIcon>
  );
}

/** Split one line on backticks; matched spans become code chips, a trailing unmatched backtick stays literal. */
function renderInlineCode(line: string, keyPrefix: string): ReactNode[] {
  const parts = line.split("`");
  const unmatched = parts.length % 2 === 0;
  return parts.map((part, i) => {
    if (i % 2 === 1 && !(unmatched && i === parts.length - 1)) {
      return (
        <code key={`${keyPrefix}-c${i}`} className="msg-code">
          {part}
        </code>
      );
    }
    const text = unmatched && i === parts.length - 1 && parts.length > 1 ? `\`${part}` : part;
    return <span key={`${keyPrefix}-t${i}`}>{text}</span>;
  });
}

function MessageBody({ text, expanded }: { text: string; expanded: boolean }) {
  const lines = text.split("\n");
  const multiLine = lines.length > 1;
  return (
    <div className={`msg-card-body${expanded ? "" : " is-clamped"}`}>
      {lines.map((line, idx) => {
        const trimmed = line.trimStart();
        const bullet = trimmed.startsWith("- ") || trimmed === "-"
          ? { marker: "•", rest: trimmed === "-" ? "" : trimmed.slice(2) }
          : trimmed.startsWith("•")
            ? { marker: "•", rest: trimmed.slice(1).replace(/^\s+/, "") }
            : null;
        if (bullet) {
          return (
            <div key={idx} className="msg-line msg-line-bullet">
              <span className="msg-bullet-marker" aria-hidden="true">{bullet.marker}</span>
              <span>{renderInlineCode(bullet.rest, `l${idx}`)}</span>
            </div>
          );
        }
        const isHeadline = multiLine && idx === 0;
        return (
          <div key={idx} className={`msg-line${isHeadline ? " msg-line-headline" : ""}`}>
            {renderInlineCode(line, `l${idx}`)}
          </div>
        );
      })}
    </div>
  );
}
type ToolTypeFilter = "all" | "exec" | "edit" | "process";

/**
 * Category for the Activity type pills. Tool strings are the stored
 * `session.*` names from the agent invoke call sites (agent.ts):
 * session.exec, session.write, session.edit, session.read, and the
 * session.process_* family (process_list, process_log, process_kill).
 */
function toolCategory(tool: string): "exec" | "edit" | "process" | "other" {
  if (tool === "session.exec") return "exec";
  if (tool === "session.edit" || tool === "session.write") return "edit";
  if (tool.startsWith("session.process")) return "process";
  return "other";
}

export interface SessionDetailPageProps {
  sessionId: string;
  refreshTick: number;
  draftNotesMap: Map<string, string>;
  toolFilterMap: Map<string, ToolCallFilterState>;
  urlSearch?: string;
  zombieStaleMs?: number;
}

export function SessionDetailPage({
  sessionId,
  refreshTick,
  draftNotesMap,
  toolFilterMap,
  urlSearch = "",
  zombieStaleMs,
}: SessionDetailPageProps) {
  const { showToast, triggerRefresh } = useDashboardActions();
  const [st, setSt] = useState<SessionDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [confirmStop, setConfirmStop] = useState(false);
  const [confirmReap, setConfirmReap] = useState(false);
  const [archBusy, setArchBusy] = useState(false);

  const [activeTab, setActiveTab] = useState<WorkbenchTab>(
    () => parseSessionViewFromSearch(urlSearch).tab ?? "toolcalls",
  );
  const [tcTypeFilter, setTcTypeFilter] = useState<ToolTypeFilter>(() => {
    const parsed = parseSessionViewFromSearch(urlSearch);
    return parsed.tab === "toolcalls" && isValidTcType(parsed.type) ? parsed.type : "all";
  });
  const [focusState, setFocusState] = useState<{ id: string } | null>(() => {
    const parsed = parseSessionViewFromSearch(urlSearch);
    return parsed.focus ? { id: parsed.focus } : null;
  });
  const [focusHighlightId, setFocusHighlightId] = useState<string | null>(null);
  const [notePopOpen, setNotePopOpen] = useState(false);
  const [expandedToolCalls, setExpandedToolCalls] = useState<ReadonlySet<string>>(new Set());
  const [expandedMessages, setExpandedMessages] = useState<ReadonlySet<string>>(new Set());
  const [todosExpanded, setTodosExpanded] = useState(false);
  const [narrativeExpanded, setNarrativeExpanded] = useState(false);
  const [activityAtBottom, setActivityAtBottom] = useState(true);
  const activityPanelRef = useRef<HTMLDivElement | null>(null);
  const notePopWrapRef = useRef<HTMLSpanElement | null>(null);
  const urlSearchRef = useRef(urlSearch);
  const lastUrlSearchRef = useRef(urlSearch);
  const consumedFocusRef = useRef("");
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [tcFilter, setTcFilter] = useState<ToolCallFilterState>(() => {
    const base = toolFilterMap.get(sessionId) || { query: "", status: "all", newestFirst: false };
    const parsed = parseSessionViewFromSearch(urlSearch);
    if (parsed.tab !== "toolcalls") return base;
    return {
      ...base,
      query: parsed.q !== undefined ? parsed.q : base.query,
      status: isValidTcStatus(parsed.status) ? parsed.status : base.status,
    };
  });
  const [expandedEvents, setExpandedEvents] = useState<ReadonlySet<string>>(new Set());
  const [evFilter, setEvFilter] = useState<{ query: string; selectedTypes: string[] | null; newestFirst: boolean }>(() => {
    const parsed = parseSessionViewFromSearch(urlSearch);
    if (parsed.tab !== "events") return { query: "", selectedTypes: null, newestFirst: false };
    return {
      query: parsed.q ?? "",
      selectedTypes:
        parsed.type === undefined
          ? null
          : parsed.type === ""
            ? []
            : parsed.type.split(",").map((t) => t.trim()).filter(Boolean),
      newestFirst: false,
    };
  });
  const [evTypesOpen, setEvTypesOpen] = useState(false);
  const evTypesWrapRef = useRef<HTMLSpanElement | null>(null);
  const [msgFilter, setMsgFilter] = useState<{ query: string; newestFirst: boolean }>(() => {
    const parsed = parseSessionViewFromSearch(urlSearch);
    return { query: parsed.tab === "messages" ? parsed.q ?? "" : "", newestFirst: false };
  });
  const [railWidth, setRailWidth] = useState<number>(() => readDetailRailWidth());
  const [railCollapsed, setRailCollapsed] = useState<boolean>(() => readDetailRailCollapsed());
  const [railDragging, setRailDragging] = useState(false);
  const railDragCleanupRef = useRef<(() => void) | null>(null);
  const [events, setEvents] = useState<SessionEventRow[] | null>(null);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsError, setEventsError] = useState<string | null>(null);

  const [expandedFiles, setExpandedFiles] = useState<ReadonlySet<string>>(new Set());
  const [fileQuery, setFileQuery] = useState(() => {
    const parsed = parseSessionViewFromSearch(urlSearch);
    return parsed.tab === "files" ? parsed.q ?? "" : "";
  });
  const [fileGroupByDirectory, setFileGroupByDirectory] = useState(true);
  const [expandedProcesses, setExpandedProcesses] = useState<ReadonlySet<string>>(new Set());
  const [procQuery, setProcQuery] = useState(() => {
    const parsed = parseSessionViewFromSearch(urlSearch);
    return parsed.tab === "processes" ? parsed.q ?? "" : "";
  });
  const [procStatus, setProcStatus] = useState<ProcStatusFilter>(() => {
    const parsed = parseSessionViewFromSearch(urlSearch);
    return parsed.tab === "processes" && isValidProcStatus(parsed.status) ? parsed.status : "all";
  });

  const reqSeqRef = useRef(0);
  const evSeqRef = useRef(0);
  const stRef = useRef<SessionDetail | null>(null);
  const eventsRef = useRef<SessionEventRow[] | null>(null);
  const activeTabRef = useRef(activeTab);
  const tcFilterRef = useRef(tcFilter);
  const tcTypeFilterRef = useRef(tcTypeFilter);
  const evFilterRef = useRef(evFilter);
  const msgFilterRef = useRef(msgFilter);
  const fileQueryRef = useRef(fileQuery);
  const procQueryRef = useRef(procQuery);
  const procStatusRef = useRef(procStatus);
  urlSearchRef.current = urlSearch;
  stRef.current = st;
  eventsRef.current = events;
  activeTabRef.current = activeTab;
  tcFilterRef.current = tcFilter;
  tcTypeFilterRef.current = tcTypeFilter;
  evFilterRef.current = evFilter;
  msgFilterRef.current = msgFilter;
  fileQueryRef.current = fileQuery;
  procQueryRef.current = procQuery;
  procStatusRef.current = procStatus;

  useEffect(() => {
    const parsed = parseSessionViewFromSearch(urlSearchRef.current);
    setSt(null);
    setLoadError(null);
    setConfirmStop(false);
    setConfirmReap(false);
    setActiveTab(parsed.tab ?? "toolcalls");
    setTcTypeFilter(
      parsed.tab === "toolcalls" && isValidTcType(parsed.type) ? parsed.type : "all",
    );
    setExpandedToolCalls(new Set());
    setExpandedMessages(new Set());
    setTodosExpanded(false);
    setNarrativeExpanded(false);
    setActivityAtBottom(true);
    const tcBase =
      toolFilterMap.get(sessionId) || { query: "", status: "all", newestFirst: false };
    setTcFilter(
      parsed.tab === "toolcalls"
        ? {
            ...tcBase,
            query: parsed.q !== undefined ? parsed.q : tcBase.query,
            status: isValidTcStatus(parsed.status) ? parsed.status : tcBase.status,
          }
        : tcBase,
    );
    setExpandedEvents(new Set());
    setEvFilter(
      parsed.tab === "events"
        ? {
            query: parsed.q ?? "",
            selectedTypes:
              parsed.type === undefined
                ? null
                : parsed.type === ""
                  ? []
                  : parsed.type.split(",").map((t) => t.trim()).filter(Boolean),
            newestFirst: false,
          }
        : { query: "", selectedTypes: null, newestFirst: false },
    );
    setEvTypesOpen(false);
    setMsgFilter({
      query: parsed.tab === "messages" ? parsed.q ?? "" : "",
      newestFirst: false,
    });
    setEvents(null);
    setEventsError(null);
    setExpandedFiles(new Set());
    setFileQuery(parsed.tab === "files" ? parsed.q ?? "" : "");
    setExpandedProcesses(new Set());
    setProcQuery(parsed.tab === "processes" ? parsed.q ?? "" : "");
    setProcStatus(
      parsed.tab === "processes" && isValidProcStatus(parsed.status) ? parsed.status : "all",
    );
    setFocusHighlightId(null);
    setNotePopOpen(false);
    consumedFocusRef.current = "";
    setFocusState(parsed.focus ? { id: parsed.focus } : null);
  }, [sessionId, draftNotesMap, toolFilterMap]);

  useEffect(() => {
    if (!evTypesOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setEvTypesOpen(false);
    };
    const onMouseDown = (e: MouseEvent) => {
      const wrap = evTypesWrapRef.current;
      if (wrap && !wrap.contains(e.target as Node)) setEvTypesOpen(false);
      else if (!wrap) setEvTypesOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onMouseDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onMouseDown);
    };
  }, [evTypesOpen]);

  useEffect(() => {
    const seq = ++reqSeqRef.current;
    let active = true;
    void api<SessionDetail>(`/api/sessions/${encodeURIComponent(sessionId)}`)
      .then((res) => {
        if (!active || seq !== reqSeqRef.current) return;
        document.title = `CAC: ${res.project || sessionId.slice(0, 8)}`;
        setSt(res);
        setLoadError(null);
      })
      .catch((e) => {
        if (!active || seq !== reqSeqRef.current) return;
        setLoadError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      active = false;
    };
  }, [sessionId, refreshTick]);

  useEffect(() => {
    if (!notePopOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setNotePopOpen(false);
    };
    const onMouseDown = (e: MouseEvent) => {
      const wrap = notePopWrapRef.current;
      if (wrap && !wrap.contains(e.target as Node)) setNotePopOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onMouseDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onMouseDown);
    };
  }, [notePopOpen]);

  const fetchEventLog = useCallback(async () => {
    const seq = ++evSeqRef.current;
    setEventsLoading(true);
    setEventsError(null);
    try {
      const res = await api<{ events?: SessionEventRow[] }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/events`,
      );
      if (seq !== evSeqRef.current) return;
      setEvents(res.events || []);
    } catch (e) {
      if (seq !== evSeqRef.current) return;
      setEventsError(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === evSeqRef.current) setEventsLoading(false);
    }
  }, [sessionId]);

  // Opening the Events tab refetches, mirroring the old accordion-open
  // fetch, and a refresh tick refetches while the tab is showing.
  useEffect(() => {
    if (activeTab === "events") {
      void fetchEventLog();
    }
  }, [activeTab, refreshTick, fetchEventLog]);

  // Preload the log once per session so the Events panel can render from
  // the same fetch when its tab opens.
  useEffect(() => {
    void fetchEventLog();
  }, [fetchEventLog]);

  useEffect(() => {
    return () => {
      railDragCleanupRef.current?.();
      railDragCleanupRef.current = null;
    };
  }, []);

  const rawUpdateTcFilter = useCallback(
    (updater: (prev: ToolCallFilterState) => ToolCallFilterState) => {
      setTcFilter((prev) => {
        const next = updater(prev);
        toolFilterMap.set(sessionId, next);
        return next;
      });
    },
    [sessionId, toolFilterMap],
  );

  const updateTcFilter = useCallback(
    (updater: (prev: ToolCallFilterState) => ToolCallFilterState) => {
      setFocusState(null);
      rawUpdateTcFilter(updater);
    },
    [rawUpdateTcFilter],
  );

  const snapshotFromRefs = useCallback((): SessionFilterSnapshot => ({
    tcQuery: tcFilterRef.current.query,
    tcStatus: tcFilterRef.current.status,
    tcType: tcTypeFilterRef.current,
    evQuery: evFilterRef.current.query,
    evTypes: evFilterRef.current.selectedTypes,
    msgQuery: msgFilterRef.current.query,
    fileQuery: fileQueryRef.current,
    procQuery: procQueryRef.current,
    procStatus: procStatusRef.current,
  }), []);

  const neutralizeTab = useCallback(
    (tab: WorkbenchTab) => {
      if (tab === "toolcalls") {
        rawUpdateTcFilter((prev) => ({ ...prev, query: "", status: "all" }));
        setTcTypeFilter("all");
      } else if (tab === "processes") {
        setProcQuery("");
        setProcStatus("all");
      } else if (tab === "events") {
        setEvFilter((prev) => ({ ...prev, query: "", selectedTypes: null }));
      }
    },
    [rawUpdateTcFilter],
  );

  const navigateToView = useCallback(
    (opts: { tab: WorkbenchTab; focus?: string; tcQuery?: string; resetTcFilters?: boolean }) => {
      const snap = snapshotFromRefs();
      if (opts.tcQuery !== undefined) {
        snap.tcQuery = opts.tcQuery;
        snap.tcStatus = "all";
      }
      if (opts.resetTcFilters) {
        snap.tcQuery = "";
        snap.tcStatus = "all";
        snap.tcType = "all";
      }
      const built = buildSessionViewSearch(serializeForTab(opts.tab, snap, opts.focus));
      try {
        if (typeof location !== "undefined" && typeof history !== "undefined" && typeof history.pushState === "function") {
          history.pushState(null, "", location.pathname + built);
          lastUrlSearchRef.current = built;
        }
      } catch {
        // history unavailable: tab state still switches below
      }
      setActiveTab(opts.tab);
      if (opts.tcQuery !== undefined || opts.resetTcFilters) {
        rawUpdateTcFilter((prev) => ({
          ...prev,
          query: snap.tcQuery,
          status: snap.tcStatus,
        }));
        setTcTypeFilter(snap.tcType as ToolTypeFilter);
      }
      setFocusState(opts.focus ? { id: opts.focus } : null);
    },
    [rawUpdateTcFilter, snapshotFromRefs],
  );

  const handleJumpToProcess = useCallback(
    (processId: string) => navigateToView({ tab: "processes", focus: processId }),
    [navigateToView],
  );
  const handleJumpToCall = useCallback(
    (callId: string) => navigateToView({ tab: "toolcalls", focus: callId }),
    [navigateToView],
  );

  const applyParsed = useCallback(
    (parsed: ParsedSessionView) => {
      const currentTab = activeTabRef.current;
      if (parsed.tab) setActiveTab(parsed.tab);
      const targetTab = parsed.tab ?? currentTab;
      if (targetTab === "toolcalls") {
        if (parsed.q !== undefined || parsed.status !== undefined) {
          rawUpdateTcFilter((prev) => ({
            ...prev,
            query: parsed.q !== undefined ? parsed.q : prev.query,
            status: isValidTcStatus(parsed.status) ? parsed.status : prev.status,
          }));
        }
        if (parsed.type !== undefined && isValidTcType(parsed.type)) setTcTypeFilter(parsed.type);
      } else if (targetTab === "events") {
        if (parsed.q !== undefined) setEvFilter((prev) => ({ ...prev, query: parsed.q ?? "" }));
        if (parsed.type !== undefined) {
          const types =
            parsed.type === ""
              ? []
              : parsed.type.split(",").map((t) => t.trim()).filter(Boolean);
          setEvFilter((prev) => ({ ...prev, selectedTypes: types }));
        }
      } else if (targetTab === "messages") {
        if (parsed.q !== undefined) setMsgFilter((prev) => ({ ...prev, query: parsed.q ?? "" }));
      } else if (targetTab === "files") {
        if (parsed.q !== undefined) setFileQuery(parsed.q);
      } else if (targetTab === "processes") {
        if (parsed.q !== undefined) setProcQuery(parsed.q);
        if (parsed.status !== undefined && isValidProcStatus(parsed.status)) setProcStatus(parsed.status);
      }
      if (parsed.focus) {
        const stNow = stRef.current;
        const evNow = eventsRef.current;
        let foundTab: WorkbenchTab | undefined;
        if (stNow?.tool_calls.some((c) => c.call_id === parsed.focus)) foundTab = "toolcalls";
        else if (stNow?.processes.some((p) => p.process_id === parsed.focus)) foundTab = "processes";
        else if (
          parsed.focus.startsWith("ev-") &&
          evNow?.some((e) => `ev-${e.seq}` === parsed.focus)
        ) {
          foundTab = "events";
        }
        if (foundTab && foundTab !== targetTab) {
          neutralizeTab(foundTab);
          setActiveTab(foundTab);
        }
        setFocusState({ id: parsed.focus });
      } else {
        setFocusState(null);
      }
    },
    [neutralizeTab, rawUpdateTcFilter],
  );

  useEffect(() => {
    if (urlSearch === lastUrlSearchRef.current) return;
    lastUrlSearchRef.current = urlSearch;
    applyParsed(parseSessionViewFromSearch(urlSearch));
  }, [urlSearch, applyParsed]);

  useEffect(() => {
    const snap: SessionFilterSnapshot = {
      tcQuery: tcFilter.query,
      tcStatus: tcFilter.status,
      tcType: tcTypeFilter,
      evQuery: evFilter.query,
      evTypes: evFilter.selectedTypes,
      msgQuery: msgFilter.query,
      fileQuery,
      procQuery,
      procStatus,
    };
    const built = buildSessionViewSearch(
      serializeForTab(activeTab, snap, focusState?.id || undefined),
    );
    try {
      if (
        typeof location === "undefined" ||
        typeof history === "undefined" ||
        typeof history.replaceState !== "function"
      ) {
        return;
      }
      const curSearch = typeof location.search === "string" ? location.search : "";
      if (built === curSearch) {
        lastUrlSearchRef.current = built;
        return;
      }
      history.replaceState(null, "", location.pathname + built);
      lastUrlSearchRef.current = built;
    } catch {
      return;
    }
  }, [activeTab, tcFilter, tcTypeFilter, evFilter, msgFilter, fileQuery, procQuery, procStatus, focusState?.id]);

  useEffect(() => {
    if (!focusState?.id) return;
    const id = focusState.id;
    const locSearch =
      typeof location !== "undefined" && typeof location.search === "string" ? location.search : "";
    const guardKey = `${id}@${locSearch}@${urlSearch}`;
    if (consumedFocusRef.current === guardKey) return;
    const stNow = stRef.current;
    const evNow = eventsRef.current;
    let kindTab: WorkbenchTab | undefined;
    let rowId: string | undefined;
    if (id.startsWith("ev-")) {
      if (evNow === null) return;
      const seq = id.slice(3);
      if (!evNow.some((e) => String(e.seq) === seq)) {
        consumedFocusRef.current = guardKey;
        return;
      }
      kindTab = "events";
      rowId = `ev-row-${seq}`;
    } else {
      if (!stNow) return;
      if (stNow.tool_calls.some((c) => c.call_id === id)) {
        kindTab = "toolcalls";
        rowId = `tc-row-${id}`;
      } else if (stNow.processes.some((pr) => pr.process_id === id)) {
        kindTab = "processes";
        rowId = `proc-row-${id}`;
      } else {
        consumedFocusRef.current = guardKey;
        return;
      }
    }
    if (!kindTab || !rowId) return;
    if (activeTab !== kindTab) {
      neutralizeTab(kindTab);
      setActiveTab(kindTab);
      return;
    }
    // Row must be visible under current filters; neutralize once if hidden.
    let visible = true;
    if (kindTab === "toolcalls" && stNow) {
      const filtered = filterToolCalls(stNow.tool_calls, tcFilterRef.current).filter(
        (c) => tcTypeFilterRef.current === "all" || toolCategory(c.tool) === tcTypeFilterRef.current,
      );
      visible = filtered.some((c) => c.call_id === id);
    } else if (kindTab === "processes" && stNow) {
      visible = filterProcesses(stNow.processes, {
        query: procQueryRef.current,
        status: procStatusRef.current,
      }).some((pr) => pr.process_id === id);
    } else if (kindTab === "events" && evNow) {
      visible = filterEvents(evNow, {
        query: evFilterRef.current.query,
        type: evFilterRef.current.selectedTypes ?? "all",
        newestFirst: false,
      }).some((e) => `ev-${e.seq}` === id);
    }
    if (!visible) {
      neutralizeTab(kindTab);
      if (kindTab === "toolcalls") {
        setExpandedToolCalls((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
      } else if (kindTab === "processes") {
        setExpandedProcesses((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
      } else {
        setExpandedEvents((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
      }
      consumedFocusRef.current = guardKey;
      setFocusHighlightId(id);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = setTimeout(() => {
        setFocusHighlightId((cur) => (cur === id ? null : cur));
      }, 2500);
      if (typeof document !== "undefined") {
        const el = document.getElementById(rowId);
        try {
          el?.scrollIntoView({ block: "center", behavior: "smooth" });
        } catch {
          // scroll is best-effort
        }
      }
      return;
    }
    if (kindTab === "toolcalls") {
      setExpandedToolCalls((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
    } else if (kindTab === "processes") {
      setExpandedProcesses((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
    } else {
      setExpandedEvents((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
    }
    consumedFocusRef.current = guardKey;
    if (typeof document === "undefined") return;
    const el = document.getElementById(rowId);
    if (!el) return;
    try {
      el.scrollIntoView({ block: "center", behavior: "smooth" });
    } catch {
      // scroll is best-effort
    }
    setFocusHighlightId(id);
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => {
      setFocusHighlightId((cur) => (cur === id ? null : cur));
    }, 2500);
  }, [st, events, activeTab, focusState?.id, urlSearch]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    };
  }, []);

  const toggleEvent = useCallback((key: string) => {
    setExpandedEvents((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const persistRailWidth = (next: number) => {
    const clamped = clampDetailRailWidth(next);
    setRailWidth(clamped);
    writeDetailRailWidth(clamped);
    return clamped;
  };

  const toggleRailCollapsed = () => {
    setRailCollapsed((prev) => {
      const next = !prev;
      writeDetailRailCollapsed(next);
      return next;
    });
  };

  const onRailResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (railCollapsed || event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = railWidth;
    let lastWidth = startWidth;
    setRailDragging(true);
    document.body.classList.add("detail-rail-resizing");
    const onMove = (moveEvent: globalThis.PointerEvent) => {
      lastWidth = clampDetailRailWidth(startWidth + (startX - moveEvent.clientX));
      setRailWidth(lastWidth);
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.classList.remove("detail-rail-resizing");
      setRailDragging(false);
      if (railDragCleanupRef.current === cleanup) railDragCleanupRef.current = null;
    };
    const onUp = () => {
      cleanup();
      writeDetailRailWidth(lastWidth);
    };
    railDragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const onRailResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      persistRailWidth(railWidth + 16);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      persistRailWidth(railWidth - 16);
    }
  };

  const onRailResizeDoubleClick = () => {
    persistRailWidth(DETAIL_RAIL_WIDTH_DEFAULT);
  };

  const toggleFile = useCallback((key: string) => {
    setExpandedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const toggleProcess = useCallback((key: string) => {
    setExpandedProcesses((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const toggleToolCall = useCallback((key: string) => {
    setExpandedToolCalls((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const toggleMessage = useCallback((key: string) => {
    setExpandedMessages((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const handleNoteButton = () => {
    if (activeTab === "notes") {
      if (typeof document !== "undefined") {
        document.getElementById("session-note-composer")?.focus();
      }
      return;
    }
    setNotePopOpen((open) => !open);
  };

  const handleActivityScroll = () => {
    const el = activityPanelRef.current;
    if (!el) return;
    setActivityAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 80);
  };

  const handleJumpToLatest = () => {
    const el = activityPanelRef.current;
    if (!el) return;
    try {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    } catch {
      el.scrollTop = el.scrollHeight;
    }
    setActivityAtBottom(true);
  };

  const handleArchiveToggle = async (archive: boolean) => {
    setArchBusy(true);
    try {
      await api(`/api/sessions/${encodeURIComponent(sessionId)}/${archive ? "archive" : "unarchive"}`, {
        method: "POST",
      });
      showToast(archive ? "Session archived." : "Session restored.", "ok");
      triggerRefresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      showToast(`${archive ? "Archive" : "Restore"} failed (${msg}). Try again.`, "err");
    } finally {
      setArchBusy(false);
    }
  };

  const failedTotal = useMemo(
    () => (st ? filterToolCalls(st.tool_calls, { status: "failed" }).length : 0),
    [st],
  );
  const shownToolCalls = useMemo(() => {
    if (!st) return [];
    const filtered = filterToolCalls(st.tool_calls, tcFilter);
    return tcTypeFilter === "all"
      ? filtered
      : filtered.filter((c) => toolCategory(c.tool) === tcTypeFilter);
  }, [st, tcFilter, tcTypeFilter]);
  const shownEvents = useMemo(
    () =>
      filterEvents(events ?? [], {
        query: evFilter.query,
        type: evFilter.selectedTypes ?? "all",
        newestFirst: evFilter.newestFirst,
      }),
    [events, evFilter],
  );
  const eventTypeCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const ev of events ?? []) {
      if (!ev || typeof ev.type !== "string" || !ev.type) continue;
      counts.set(ev.type, (counts.get(ev.type) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([type, count]) => ({ type, count }))
      .sort((a, b) => b.count - a.count || (a.type < b.type ? -1 : a.type > b.type ? 1 : 0));
  }, [events]);
  const allEventTypes = eventTypeCounts.map((c) => c.type);
  const effectiveEventTypes = evFilter.selectedTypes ?? allEventTypes;
  const evTypesAllSelected = allEventTypes.length > 0 && effectiveEventTypes.length === allEventTypes.length;
  const evTypesPartial = effectiveEventTypes.length > 0 && effectiveEventTypes.length < allEventTypes.length;
  const toggleEventType = (type: string) => {
    setFocusState(null);
    const effective = evFilter.selectedTypes ?? allEventTypes;
    const next = effective.includes(type) ? effective.filter((t) => t !== type) : [...effective, type];
    setEvFilter((prev) => ({ ...prev, selectedTypes: next }));
  };
  const toggleAllEventTypes = () => {
    setFocusState(null);
    setEvFilter((prev) => ({
      ...prev,
      selectedTypes: evTypesAllSelected ? [] : null,
    }));
  };
  const shownMessages = useMemo(() => {
    if (!st) return [];
    const entries = st.messages.map((message, originalIdx) => ({
      message,
      originalIdx,
      text: message.text,
    }));
    return filterMessages(entries, msgFilter);
  }, [st, msgFilter]);
  const parsedDiffFiles = useMemo(
    () => (st && st.diff && st.diff.diff ? parseUnifiedDiff(st.diff.diff) : []),
    [st],
  );
  // Fallback file list (ENC-1014): structured file tools only. session.exec
  // targets are commands, never paths, so they stay out. Groups keep
  // first-seen order (the order tool_calls carry them).
  const fallbackFileGroups = useMemo(() => {
    const groups: Array<{ path: string; edits: number; mostRecent: string }> = [];
    const indexByPath = new Map<string, number>();
    for (const c of st?.tool_calls ?? []) {
      if ((c.tool !== "session.write" && c.tool !== "session.edit") || !c.target) continue;
      const existingIdx = indexByPath.get(c.target);
      if (existingIdx === undefined) {
        indexByPath.set(c.target, groups.length);
        groups.push({ path: c.target, edits: 1, mostRecent: c.started_at });
      } else {
        const group = groups[existingIdx];
        group.edits += 1;
        if (Date.parse(c.started_at) >= Date.parse(group.mostRecent)) group.mostRecent = c.started_at;
      }
    }
    return groups;
  }, [st]);
  // Per-path write/edit stats merged into both Files-tab modes: diff rows
  // look their file up here, fallback rows expand their recorded calls.
  const fileStatsByPath = useMemo(() => {
    const stats = new Map<
      string,
      { edits: number; mostRecent: string; calls: Array<{ tool: string; started_at: string; call_id?: string }> }
    >();
    for (const c of st?.tool_calls ?? []) {
      if ((c.tool !== "session.write" && c.tool !== "session.edit") || !c.target) continue;
      const existing = stats.get(c.target);
      if (!existing) {
        stats.set(c.target, {
          edits: 1,
          mostRecent: c.started_at,
          calls: [{ tool: c.tool, started_at: c.started_at, call_id: c.call_id }],
        });
      } else {
        existing.edits += 1;
        existing.calls.push({ tool: c.tool, started_at: c.started_at, call_id: c.call_id });
        if (Date.parse(c.started_at) >= Date.parse(existing.mostRecent)) existing.mostRecent = c.started_at;
      }
    }
    return stats;
  }, [st]);
  // Unified Files-tab rows. A parsed diff wins; the fallback groups show
  // only when no diff file was recorded.
  const fileRows = useMemo<FileWorkbenchRow[]>(() => {
    if (parsedDiffFiles.length > 0) {
      return parsedDiffFiles.map((diffFile) => {
        const stats =
          fileStatsByPath.get(diffFile.path) ??
          (diffFile.oldPath ? fileStatsByPath.get(diffFile.oldPath) : undefined);
        return {
          path: diffFile.path,
          oldPath: diffFile.oldPath,
          diffFile,
          edits: stats?.edits ?? 0,
          mostRecent: stats ? stats.mostRecent : null,
          calls: stats ? stats.calls : [],
        };
      });
    }
    return fallbackFileGroups.map((group) => {
      const stats = fileStatsByPath.get(group.path);
      return {
        path: group.path,
        edits: group.edits,
        mostRecent: group.mostRecent,
        calls: stats ? stats.calls : [],
      };
    });
  }, [parsedDiffFiles, fallbackFileGroups, fileStatsByPath]);
  const fileCommonPrefix = useMemo(
    () => commonStripPrefix(fileRows.map((r) => r.path)),
    [fileRows],
  );
  const shownFileRows = useMemo(
    () => filterFiles(fileRows, { query: fileQuery }),
    [fileRows, fileQuery],
  );
  const shownProcesses = useMemo(
    () => (st ? filterProcesses(st.processes, { query: procQuery, status: procStatus }) : []),
    [st, procQuery, procStatus],
  );

  if (loadError && !st) {
    return <p className="err">{`Load failed (${loadError}). Reload to try again.`}</p>;
  }
  if (!st) {
    return <p className="muted">Loading...</p>;
  }

  const doneCount = st.todos.filter((t) => t.status === "done").length;

  const zombie = isZombieSession(st, undefined, zombieStaleMs);
  const shortId = sessionId.slice(0, 8);
  // Title fallback mirrors the Sessions page primary line.
  const displayTitle = st.title?.trim() || st.project || `${shortId}…`;
  const startMs = st.created_at ? Date.parse(st.created_at) : NaN;
  // No finished_at exists on SessionState: completion/failure carry the
  // terminal timestamp, and a stopped session ends at its last activity.
  const finishIso =
    st.completion?.at || st.failure?.at || (isFinishedStatus(st.status) ? st.last_activity_at : null);
  const finishMs = finishIso ? Date.parse(finishIso) : NaN;
  const runtimeEndMs = Number.isFinite(finishMs)
    ? finishMs
    : st.last_activity_at
      ? Date.parse(st.last_activity_at)
      : NaN;
  const runtimeText =
    Number.isFinite(startMs) && Number.isFinite(runtimeEndMs) && runtimeEndMs >= startMs
      ? formatRuntime(runtimeEndMs - startMs)
      : null;
  const filesCount = parsedDiffFiles.length > 0 ? parsedDiffFiles.length : fallbackFileGroups.length;
  const diffByPath = new Map(parsedDiffFiles.map((f) => [f.path, f]));
  // Narrative strip source: the completion summary only. No summary, no strip.
  const narrativeText = st.completion?.summary?.trim() || "";
  // Texts past this length get the Show more toggle; shorter ones render whole.
  const narrativeLong = narrativeText.length > 240;

  const typeCounts: Record<ToolTypeFilter, number> = {
    all: st.tool_calls.length,
    exec: st.tool_calls.filter((c) => toolCategory(c.tool) === "exec").length,
    edit: st.tool_calls.filter((c) => toolCategory(c.tool) === "edit").length,
    process: st.tool_calls.filter((c) => toolCategory(c.tool) === "process").length,
  };

  const tabs: Array<{ id: WorkbenchTab; label: string; count?: number }> = [
    { id: "toolcalls", label: "Tool Calls", count: st.tool_calls.length },
    { id: "events", label: "Events", count: st.event_count > 0 ? st.event_count : undefined },
    { id: "messages", label: "Messages", count: st.messages.length > 0 ? st.messages.length : undefined },
    { id: "files", label: "Files", count: filesCount > 0 ? filesCount : undefined },
    { id: "processes", label: "Processes", count: st.processes.length },
    { id: "notes", label: "Notes & Summary" },
  ];

  const isDiffMode = parsedDiffFiles.length > 0;
  const jumpFileToToolCalls = (path: string) => {
    const normalized = path.replace(/^\.\//, "");
    updateTcFilter((prev) => ({
      query: normalized,
      status: "all",
      newestFirst: prev.newestFirst,
    }));
    navigateToView({ tab: "toolcalls", tcQuery: normalized });
  };
  const renderFileRow = (row: FileWorkbenchRow) => {
    const expanded = expandedFiles.has(row.path);
    const category = fileCategory(row.path);
    const name = splitFilePath(row.path).name;
    const displayDir = displayDirFor(row.path, fileCommonPrefix);
    const diffFile = row.diffFile;
    return (
      <div key={row.path} className="tc-row wb-file-row">
        <div className="tc-row-main">
          <button
            type="button"
            className="tc-expand"
            aria-expanded={expanded}
            aria-label={`${expanded ? "Collapse" : "Expand"} ${name} details`}
            onClick={(e) => {
              e.stopPropagation();
              toggleFile(row.path);
            }}
          >
            <svg
              className="row-chevron tc-chevron"
              width="14"
              height="14"
              viewBox="0 0 16 16"
              aria-hidden="true"
            >
              <path
                d="M6 3.5L10.5 8L6 12.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
          <span className={`wb-file-cat wb-file-cat-${category}`} title={category} aria-hidden="true" />
          <button
            type="button"
            className="wb-file-primary"
            title={row.oldPath ? `${row.oldPath} -> ${row.path}` : row.path}
            onClick={() => jumpFileToToolCalls(row.path)}
          >
            <span className="wb-file-name">{name}</span>
            {displayDir && <span className="wb-file-dir mono">{displayDir}</span>}
          </button>
          <span className="wb-file-meta">
            {diffFile && (
              <>
                <span className="muted small">{DIFF_STATUS_WORD[diffFile.status]}</span>
                {diffFile.binary ? (
                  <span className="muted small">Binary</span>
                ) : (
                  <span className="diff-counts small">
                    <span className="exit-ok">{`+${diffFile.additions}`}</span>{" "}
                    <span className="exit-fail">{`-${diffFile.deletions}`}</span>
                  </span>
                )}
              </>
            )}
            {row.edits > 0 && (
              <span className={`wb-file-edits${row.edits > 1 ? " wb-file-edits-multi" : ""}`}>
                {row.edits === 1 ? "1 edit" : `${row.edits} edits`}
              </span>
            )}
            {row.mostRecent && (
              <span className="tc-time">
                <ListTimestamp iso={row.mostRecent} />
              </span>
            )}
          </span>
          <span
            className="wb-file-copy"
            onClick={(e) => {
              e.stopPropagation();
            }}
          >
            <CopyButton
              text={row.path}
              label=""
              icon={
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  aria-hidden="true"
                >
                  <rect x="5" y="5" width="9" height="9" rx="1.5" />
                  <path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5" />
                </svg>
              }
              ariaLabel="Copy path"
              className="wb-file-copy-btn btn-ghost btn-sm"
              title="Copy path"
            />
          </span>
        </div>
        {expanded &&
          (diffFile ? (
            <div className="diff-block mono fade-scroll">
              {diffFile.binary ? (
                <div className="diff-line diff-context">Binary file</div>
              ) : (
                diffFile.lines.map((line, lineIdx) => (
                  <div key={lineIdx} className={`diff-line diff-${line.kind}`}>
                    {line.text ? line.text : " "}
                  </div>
                ))
              )}
            </div>
          ) : (
            <div className="wb-file-calls">
              {row.calls.length ? (
                row.calls.map((call, callIdx) =>
                  call.call_id ? (
                    <button
                      key={callIdx}
                      type="button"
                      className="wb-file-call"
                      onClick={() =>
                        navigateToView({ tab: "toolcalls", focus: call.call_id, resetTcFilters: true })
                      }
                    >
                      <span className="mono muted">{call.tool}</span>
                      <span className="tc-time">
                        <ListTimestamp iso={call.started_at} />
                      </span>
                    </button>
                  ) : (
                    <div key={callIdx} className="wb-file-call">
                      <span className="mono muted">{call.tool}</span>
                      <span className="tc-time">
                        <ListTimestamp iso={call.started_at} />
                      </span>
                    </div>
                  ),
                )
              ) : (
                <p className="muted small">No recorded edits.</p>
              )}
            </div>
          ))}
      </div>
    );
  };
  const shownFileGroups: Array<{ key: string; rows: FileWorkbenchRow[] }> = [];
  if (fileGroupByDirectory) {
    const groupIndex = new Map<string, number>();
    for (const row of shownFileRows) {
      const key = fileGroupKey(row.path, fileCommonPrefix);
      const existingIdx = groupIndex.get(key);
      if (existingIdx === undefined) {
        groupIndex.set(key, shownFileGroups.length);
        shownFileGroups.push({ key, rows: [row] });
      } else {
        shownFileGroups[existingIdx].rows.push(row);
      }
    }
  }
  const procCounts = { running: 0, failed: 0, exited: 0 };
  for (const p of st.processes) {
    const kind = processStatusKind(p);
    if (kind === "running") procCounts.running += 1;
    else if (kind === "failed") procCounts.failed += 1;
    else procCounts.exited += 1;
  }

  return (
    <div
      className="session-workbench"
      style={{ ["--detail-rail-width" as string]: `${railWidth}px` }}
    >
      <header className="wb-header">
        <div className="wb-header-left">
          <a className="wb-backlink" href="/">
            <span aria-hidden="true">‹</span> Sessions
          </a>
          <h1 className="wb-title" title={sessionId}>
            {displayTitle}
          </h1>
          <span className={`wb-status-pill${st.status === "running" ? " is-running" : ""}`}>
            <StatusBadge status={st.status} />
          </span>
          {st.live ? (
            <span className="tag tag-live">Live VM</span>
          ) : zombie ? (
            <span className="tag tag-zombie">No live VM</span>
          ) : (
            <span className="tag">Historical</span>
          )}
          {st.kind === "setup" && <span className="tag tag-setup">Setup</span>}
          {st.kind && st.kind !== "run" && st.kind !== "setup" && (
            <span className="tag">{st.kind}</span>
          )}
          {st.archived && <span className="tag tag-archived">Archived</span>}
        </div>
        <div className="wb-header-actions">
          <span className="wb-action-group" role="group" aria-label="Utility actions">
          <CopyButton
            text={sessionId}
            label={`Copy ID ${shortId}`}
            className="btn-ghost btn-sm mono wb-copy-pill"
            title={sessionId}
          />
          <span className="wb-note-pop-wrap" ref={notePopWrapRef}>
            <button
              type="button"
              className="btn-ghost btn-sm"
              aria-haspopup="true"
              aria-expanded={notePopOpen}
              onClick={handleNoteButton}
            >
              Note
            </button>
            {notePopOpen && (
              <div className="wb-note-pop" role="dialog" aria-label="Add a note for Agent">
                <NoteComposer
                  sessionId={sessionId}
                  draftNotesMap={draftNotesMap}
                  autoFocus
                  onSubmitted={() => setNotePopOpen(false)}
                />
              </div>
            )}
          </span>
          </span>
          {((st.live || !isFinishedStatus(st.status)) || (!st.live && zombie)) && (
            <>
              <span className="wb-action-divider" aria-hidden="true" />
              <span className="wb-action-group" role="group" aria-label="Destructive actions">
                {(st.live || !isFinishedStatus(st.status)) && (
                  <button
                    type="button"
                    className="btn-danger btn-sm"
                    onClick={() => setConfirmStop(true)}
                  >
                    Stop session
                  </button>
                )}
                {!st.live && zombie && (
                  <button
                    type="button"
                    className="btn-danger btn-sm"
                    onClick={() => setConfirmReap(true)}
                  >
                    Reap session
                  </button>
                )}
              </span>
            </>
          )}
          {!st.archived && isFinishedStatus(st.status) && (
            <span className="wb-action-group" role="group" aria-label="Session actions">
              <button
                type="button"
                className="btn-ghost btn-sm"
                disabled={archBusy}
                onClick={() => {
                  void handleArchiveToggle(true);
                }}
              >
                Archive session
              </button>
            </span>
          )}
          {st.archived && isFinishedStatus(st.status) && (
            <span className="wb-action-group" role="group" aria-label="Session actions">
              <button
                type="button"
                className="btn-ghost btn-sm"
                disabled={archBusy}
                onClick={() => {
                  void handleArchiveToggle(false);
                }}
              >
                Restore session
              </button>
            </span>
          )}
          <button
            type="button"
            className="btn-ghost btn-sm wb-rail-toggle"
            aria-expanded={!railCollapsed}
            aria-label={railCollapsed ? "Expand inspector panel" : "Collapse inspector panel"}
            title={railCollapsed ? "Expand inspector panel" : "Collapse inspector panel"}
            onClick={toggleRailCollapsed}
          >
            <svg
              className="wb-rail-toggle-icon"
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <rect x="3" y="4" width="18" height="16" rx="2" />
              <path d="M15 4v16" />
            </svg>
          </button>
        </div>
      </header>
      {confirmStop && (
        <InlineConfirm
          promptText="Stops the VM and marks this session stopped. Its event log stays here."
          confirmLabel="Confirm stop"
          confirmClassName="btn-danger"
          onCancel={() => setConfirmStop(false)}
          onConfirm={async () => {
            await api(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, { method: "POST" });
            setConfirmStop(false);
            showToast("Session stopped.", "ok");
            triggerRefresh();
          }}
        />
      )}
      {confirmReap && (
        <InlineConfirm
          promptText={`Reaps session ${sessionId.slice(0, 8)}. The stale VM is destroyed and the session is marked stopped. Its event log stays here.`}
          confirmLabel="Confirm reap"
          confirmClassName="btn-danger"
          onCancel={() => setConfirmReap(false)}
          onConfirm={async () => {
            await api(`/api/sessions/${encodeURIComponent(sessionId)}/reap`, { method: "POST" });
            setConfirmReap(false);
            showToast("Session reaped.", "ok");
            triggerRefresh();
          }}
        />
      )}

      {narrativeText && (
        <div className="wb-narrative">
          <span className="wb-narrative-label">Summary</span>
          <p className={`wb-narrative-text${narrativeExpanded ? "" : " is-clamped"}`}>{narrativeText}</p>
          {narrativeLong && (
            <button
              type="button"
              className="wb-narrative-toggle"
              aria-expanded={narrativeExpanded}
              onClick={() => setNarrativeExpanded((v) => !v)}
            >
              {narrativeExpanded ? "Show less" : "Show more"}
            </button>
          )}
        </div>
      )}

      {st.waiting && (
        <section className="waiting wb-waiting">
          <h2>Waiting for Sean</h2>
          <div className="body">
            <div className="waiting-q">{st.waiting.question}</div>
            <p className="muted small">
              Waiting since <TimeDisplay iso={st.waiting.since} includeRelative />. Answer in the
              Muse or leave a note below.
            </p>
          </div>
        </section>
      )}

      <div className="wb-body">
        <div className="wb-stage">
          <div className="wb-tabbar fade-scroll" role="tablist" aria-label="Session detail">
            {tabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                id={`wb-tab-${tab.id}`}
                aria-selected={activeTab === tab.id}
                aria-controls={`wb-panel-${tab.id}`}
                className={`wb-tab${activeTab === tab.id ? " is-active" : ""}`}
                onClick={() => navigateToView({ tab: tab.id })}
              >
                {tab.label}
                {tab.count !== undefined && (
                  <span className="wb-tab-count">{tab.count}</span>
                )}
              </button>
            ))}
          </div>

          {activeTab === "toolcalls" && (
            <div
              className="wb-panel"
              role="tabpanel"
              id="wb-panel-toolcalls"
              aria-labelledby="wb-tab-toolcalls"
              aria-label="Tool Calls"
            >
                {!!st.tool_calls.length && (
                  <div className="wb-activity-toolbar">
                    <div className="toolbar tc-toolbar wb-tc-controls">
                        <input
                          id="tc-search"
                          type="search"
                          className="search-input"
                          placeholder="Filter tool calls by tool, target, or error"
                          value={tcFilter.query}
                          onChange={(e) =>
                            updateTcFilter((prev) => ({ ...prev, query: e.target.value }))
                          }
                        />
                        {(
                          [
                            ["All", "all"],
                            [`Failed (${failedTotal})`, "failed"],
                            ["Running", "running"],
                          ] as const
                        ).map(([label, statusKey]) => (
                          <button
                            key={statusKey}
                            type="button"
                            className={`kpi-pill${tcFilter.status === statusKey ? " active" : ""}`}
                            aria-pressed={tcFilter.status === statusKey}
                            onClick={() =>
                              updateTcFilter((prev) => ({ ...prev, status: statusKey }))
                            }
                          >
                            {statusKey === "failed" ? <FailedIcon /> : statusKey === "running" ? <PlayIcon /> : null}
                            {label}
                          </button>
                        ))}
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          onClick={() =>
                            updateTcFilter((prev) => ({ ...prev, newestFirst: !prev.newestFirst }))
                          }
                        >
                          <SortIcon />
                          {tcFilter.newestFirst ? "Newest first" : "Oldest first"}
                        </button>
                      <span className="wb-type-pills" role="group" aria-label="Filter by tool type">
                        {(
                          [
                            [`All (${typeCounts.all})`, "all"],
                            [`Exec (${typeCounts.exec})`, "exec"],
                            [`Edit (${typeCounts.edit})`, "edit"],
                            [`Process (${typeCounts.process})`, "process"],
                          ] as Array<[string, ToolTypeFilter]>
                        ).map(([label, typeKey]) => (
                          <button
                            key={typeKey}
                            type="button"
                            className={`kpi-pill${tcTypeFilter === typeKey ? " active" : ""}`}
                            aria-pressed={tcTypeFilter === typeKey}
                            onClick={() => {
                              setFocusState(null);
                              setTcTypeFilter(typeKey);
                            }}
                          >
                            {typeKey === "exec" ? <TerminalIcon /> : typeKey === "edit" ? <PencilIcon /> : typeKey === "process" ? <RefreshIcon /> : null}
                            {label}
                          </button>
                        ))}
                        {st.live && (
                          <span className="wb-live-pill">
                            <span className="wb-live-dot" aria-hidden="true" />
                            Live
                          </span>
                        )}
                      </span>
                    </div>
                  </div>
                )}
              <div className="wb-feed-wrap">
                <div
                  className="wb-feed fade-scroll"
                  ref={activityPanelRef}
                  onScroll={handleActivityScroll}
                >
                    {!st.tool_calls.length ? (
                      <p className="muted">No tool calls yet.</p>
                    ) : !shownToolCalls.length ? (
                      <p className="muted small">No tool calls match this filter.</p>
                    ) : (
                        shownToolCalls.map((c, idx) => {
                          const rowKey = c.call_id || `${idx}:${c.started_at}`;
                          const diffFile = c.target ? diffByPath.get(c.target) : undefined;
                          const diffSuffix =
                            diffFile && !diffFile.binary
                              ? ` (+${diffFile.additions} -${diffFile.deletions})`
                              : "";
                          return (
                            <ToolCallRow
                              key={rowKey}
                              call={c}
                              rowKey={rowKey}
                              expanded={expandedToolCalls.has(rowKey)}
                              focusHighlight={!!c.call_id && focusHighlightId === c.call_id}
                              diffSuffix={diffSuffix}
                              onToggle={toggleToolCall}
                              onJumpToProcess={handleJumpToProcess}
                            />
                          );
                        })
                    )}
                </div>
                {st.live && !activityAtBottom && st.tool_calls.length > 0 && (
                  <button type="button" className="wb-jump" onClick={handleJumpToLatest}>
                    Jump to latest
                  </button>
                )}
              </div>
            </div>
          )}

          {activeTab === "events" && (
            <div
              className="wb-panel"
              role="tabpanel"
              id="wb-panel-events"
              aria-labelledby="wb-tab-events"
              aria-label="Events"
            >
              {!!(events && events.length) && (
                <div className="wb-activity-toolbar">
                  <div className="toolbar tc-toolbar wb-tc-controls">
                    <input
                      id="ev-search"
                      type="search"
                      className="search-input"
                      placeholder="Filter events by type or payload"
                      value={evFilter.query}
                      onChange={(e) => {
                        setFocusState(null);
                        setEvFilter((prev) => ({ ...prev, query: e.target.value }));
                      }}
                    />
                    <button
                      type="button"
                      className="btn-ghost btn-sm"
                      onClick={() => {
                        setFocusState(null);
                        setEvFilter((prev) => ({ ...prev, newestFirst: !prev.newestFirst }));
                      }}
                    >
                      <SortIcon />
                      {evFilter.newestFirst ? "Newest first" : "Oldest first"}
                    </button>
                    <span className="wb-ev-types-wrap" ref={evTypesWrapRef}>
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        aria-haspopup="true"
                        aria-expanded={evTypesOpen}
                        aria-label="Filter by event type"
                        onClick={() => setEvTypesOpen((open) => !open)}
                      >
                        <FunnelIcon />
                        Event types
                        {evFilter.selectedTypes !== null && (
                          <span className="wb-tab-count">{evFilter.selectedTypes.length}</span>
                        )}
                      </button>
                      {evTypesOpen && (
                        <span className="wb-ev-types-pop fade-scroll" role="menu" aria-label="Filter by event type">
                          <label className="wb-ev-types-item wb-ev-types-all">
                            <input
                              type="checkbox"
                              aria-label="Select all event types"
                              checked={evTypesAllSelected}
                              ref={(el) => {
                                if (el) el.indeterminate = evTypesPartial;
                              }}
                              onChange={toggleAllEventTypes}
                            />
                          </label>
                          {eventTypeCounts.map(({ type, count }) => (
                            <label key={type} className="wb-ev-types-item">
                              <input
                                type="checkbox"
                                checked={effectiveEventTypes.includes(type)}
                                onChange={() => toggleEventType(type)}
                              />
                              <span>{`${type} (${count})`}</span>
                            </label>
                          ))}
                        </span>
                      )}
                    </span>
                  </div>
                </div>
              )}
              <div className="wb-panel-body fade-scroll">
                <section id="session-event-log" className="wb-events-section">
                  {eventsError && events === null ? (
                    <>
                      <p className="err small">{`Load failed (${eventsError}). Try again.`}</p>
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        disabled={eventsLoading}
                        onClick={() => {
                          void fetchEventLog();
                        }}
                      >
                        Retry recent events
                      </button>
                    </>
                  ) : events === null ? (
                    <p className="muted small">Loading...</p>
                  ) : !events.length ? (
                    <p className="muted small">No events recorded yet.</p>
                  ) : !shownEvents.length ? (
                    <p className="muted small">No events match this filter.</p>
                  ) : (
                    shownEvents.map((ev) => {
                      const rowKey = `ev-${ev.seq}`;
                      return (
                        <EventRow
                          key={rowKey}
                          event={ev}
                          rowKey={rowKey}
                          expanded={expandedEvents.has(rowKey)}
                          focusHighlight={focusHighlightId === rowKey}
                          onToggle={toggleEvent}
                          onJumpToCall={handleJumpToCall}
                          onJumpToProcess={handleJumpToProcess}
                        />
                      );
                    })
                  )}
                  {eventsError && events !== null && (
                    <>
                      <p className="err small">{`Load failed (${eventsError}). Try again.`}</p>
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        disabled={eventsLoading}
                        onClick={() => {
                          void fetchEventLog();
                        }}
                      >
                        Retry recent events
                      </button>
                    </>
                  )}
                </section>
              </div>
            </div>
          )}

          {activeTab === "messages" && (
            <div
              className="wb-panel"
              role="tabpanel"
              id="wb-panel-messages"
              aria-labelledby="wb-tab-messages"
              aria-label="Messages"
            >
              {!!st.messages.length && (
                <div className="wb-activity-toolbar">
                  <div className="toolbar tc-toolbar wb-tc-controls">
                    <input
                      id="msg-search"
                      type="search"
                      className="search-input"
                      placeholder="Search messages"
                      value={msgFilter.query}
                      onChange={(e) => {
                        setFocusState(null);
                        setMsgFilter((prev) => ({ ...prev, query: e.target.value }));
                      }}
                    />
                    <button
                      type="button"
                      className="btn-ghost btn-sm"
                      onClick={() => {
                        setFocusState(null);
                        setMsgFilter((prev) => ({ ...prev, newestFirst: !prev.newestFirst }));
                      }}
                    >
                      <SortIcon />
                      {msgFilter.newestFirst ? "Newest first" : "Oldest first"}
                    </button>
                  </div>
                </div>
              )}
              <div className="wb-panel-body fade-scroll">
                {!st.messages.length ? (
                  <p className="muted">No messages yet.</p>
                ) : !shownMessages.length ? (
                  <p className="muted small">No messages match this search.</p>
                ) : (
                  <div className="wb-messages">
                    {shownMessages.map((entry) => {
                      const m = entry.message;
                      const idx = entry.originalIdx;
                      const key = `${idx}:${m.ts}`;
                      const expanded = expandedMessages.has(key);
                      const lineCount = m.text.split("\n").length;
                      return (
                        <article key={key} className="msg-card">
                          <div className="msg-card-head">
                            <span className="msg-sender-badge">Agent</span>
                            <MessageTimestamp iso={m.ts} />
                          </div>
                          <MessageBody text={m.text} expanded={expanded} />
                          {lineCount > 6 && (
                            <button
                              type="button"
                              className="msg-readmore"
                              aria-expanded={expanded}
                              onClick={() => toggleMessage(key)}
                            >
                              {expanded ? "Show less" : "Read more"}
                            </button>
                          )}
                        </article>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}

          {activeTab === "files" && (
            <div
              className="wb-panel"
              role="tabpanel"
              id="wb-panel-files"
              aria-labelledby="wb-tab-files"
              aria-label="Files"
            >
              {!!fileRows.length && (
                <div className="wb-activity-toolbar">
                  <div className="toolbar tc-toolbar wb-tc-controls">
                    <input
                      id="file-search"
                      type="search"
                      className="search-input"
                      placeholder="Filter files by path"
                      value={fileQuery}
                      onChange={(e) => {
                        setFocusState(null);
                        setFileQuery(e.target.value);
                      }}
                    />
                    <button
                      type="button"
                      className={`kpi-pill${fileGroupByDirectory ? " active" : ""}`}
                      aria-pressed={fileGroupByDirectory}
                      onClick={() => setFileGroupByDirectory((on) => !on)}
                    >
                      Group by directory
                    </button>
                    {!isDiffMode && (
                      <span className="muted small wb-file-toolbar-note">
                        No diff was recorded for this session.
                      </span>
                    )}
                  </div>
                </div>
              )}
              <div className="wb-panel-body fade-scroll">
                {!fileRows.length ? (
                  <p className="muted">No file changes recorded for this session.</p>
                ) : (
                  <section aria-label="Files changed">
                    {isDiffMode && st.diff?.truncated && (
                      <p className="muted small diff-note">Diff truncated at capture.</p>
                    )}
                    {!shownFileRows.length ? (
                      <p className="muted small">No files match this search.</p>
                    ) : fileGroupByDirectory ? (
                      <div>
                        {shownFileGroups.map((group) => (
                          <div key={group.key}>
                            <div className="wb-file-group muted">{`${group.key} (${group.rows.length})`}</div>
                            {group.rows.map((row) => renderFileRow(row))}
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div>{shownFileRows.map((row) => renderFileRow(row))}</div>
                    )}
                  </section>
                )}
              </div>
            </div>
          )}

          {activeTab === "processes" && (
            <div
              className="wb-panel"
              role="tabpanel"
              id="wb-panel-processes"
              aria-labelledby="wb-tab-processes"
              aria-label="Processes"
            >
              {!!st.processes.length && (
                <div className="wb-activity-toolbar">
                  <div className="toolbar tc-toolbar wb-tc-controls">
                    <input
                      id="proc-search"
                      type="search"
                      className="search-input"
                      placeholder="Filter processes by command or pid"
                      value={procQuery}
                      onChange={(e) => {
                        setFocusState(null);
                        setProcQuery(e.target.value);
                      }}
                    />
                    {(
                      [
                        [`All (${st.processes.length})`, "all"],
                        [`Running (${procCounts.running})`, "running"],
                        [`Failed (${procCounts.failed})`, "failed"],
                        [`Exited (${procCounts.exited})`, "exited"],
                      ] as Array<[string, ProcStatusFilter]>
                    ).map(([label, statusKey]) => (
                      <button
                        key={statusKey}
                        type="button"
                        className={`kpi-pill${procStatus === statusKey ? " active" : ""}`}
                        aria-pressed={procStatus === statusKey}
                        onClick={() => {
                          setFocusState(null);
                          setProcStatus(statusKey);
                        }}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <div className="wb-panel-body fade-scroll">
                {!st.processes.length ? (
                  <p className="muted">No background processes.</p>
                ) : !shownProcesses.length ? (
                  <p className="muted small">No processes match this filter.</p>
                ) : (
                  shownProcesses.map((p) => {
                    const origIdx = st.processes.indexOf(p);
                    const rowKey = p.process_id || `${origIdx}:${p.started_at}`;
                    const starterCallId = p.process_id
                      ? st.tool_calls.find((tc) => tc.process_id === p.process_id)?.call_id
                      : undefined;
                    return (
                      <ProcessRow
                        key={rowKey}
                        process={p}
                        rowKey={rowKey}
                        expanded={expandedProcesses.has(rowKey)}
                        focusHighlight={!!p.process_id && focusHighlightId === p.process_id}
                        starterCallId={starterCallId}
                        onToggle={toggleProcess}
                        onJumpToCall={handleJumpToCall}
                      />
                    );
                  })
                )}
              </div>
            </div>
          )}

          {activeTab === "notes" && (
            <div
              className="wb-panel"
              role="tabpanel"
              id="wb-panel-notes"
              aria-labelledby="wb-tab-notes"
              aria-label="Notes & Summary"
            >
              <div className="wb-panel-body fade-scroll">
              {(st.completion || st.failure) && (
                <section>
                  <h2>{st.completion ? "Outcome: Completed" : "Outcome: Failed"}</h2>
                  <div className="body">
                    <div>
                      {(st.completion ? st.completion.summary : st.failure?.error) ||
                        "No summary recorded."}
                    </div>
                    <p className="muted small">
                      {st.completion ? "Completed " : "Failed "}
                      <TimeDisplay iso={(st.completion || st.failure)!.at} includeRelative />
                    </p>
                  </div>
                </section>
              )}

              <section>
                <h2>Intent notes for Agent</h2>
                <div className="body">
                  {(st.intent_notes || []).map((n, idx) => (
                    <div key={`${idx}:${n.ts}`} className="note">
                      <TimeDisplay iso={n.ts} includeRelative className="ts muted small" />
                      {"  "}
                      <span>{n.text}</span>
                    </div>
                  ))}
                  <p className="muted small">
                    Appends a note to this session&apos;s event log for Tensor to read on its next turn.
                  </p>
                  <NoteComposer
                    sessionId={sessionId}
                    draftNotesMap={draftNotesMap}
                    textareaId="session-note-composer"
                  />
                </div>
              </section>
              </div>
            </div>
          )}
        </div>

        <aside
          className={`session-rail fade-scroll${railCollapsed ? " is-collapsed" : ""}`}
          data-collapsed={railCollapsed ? "true" : "false"}
        >
          {!railCollapsed && (
            <div
              className={`session-rail-handle${railDragging ? " is-dragging" : ""}`}
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize inspector panel"
              aria-valuemin={DETAIL_RAIL_WIDTH_MIN}
              aria-valuemax={DETAIL_RAIL_WIDTH_MAX}
              aria-valuenow={railWidth}
              tabIndex={0}
              onPointerDown={onRailResizePointerDown}
              onDoubleClick={onRailResizeDoubleClick}
              onKeyDown={onRailResizeKeyDown}
            />
          )}
          <section className="wb-rail-section">
            <div className="wb-rail-heading-row">
              <h3 className="wb-rail-title">Todos</h3>
              {st.todos.length > 0 && (
                <span className="muted small wb-todo-count">{`${doneCount}/${st.todos.length}`}</span>
              )}
            </div>
            <div className="body">
              {!st.todos.length ? (
                <p className="muted">No todos yet.</p>
              ) : (
                <>
                  <div className="todo-progress">
                    <div
                      className="todo-progress-bar"
                      style={{ width: `${Math.round((doneCount / st.todos.length) * 100)}%` }}
                    />
                  </div>
                  {doneCount === st.todos.length && st.todos.length > 0 ? (
                    <>
                      <button
                        type="button"
                        className="btn-ghost btn-sm wb-todos-toggle"
                        aria-expanded={todosExpanded}
                        onClick={() => setTodosExpanded((v) => !v)}
                      >
                        {todosExpanded ? "Hide completed" : `Show completed (${st.todos.length})`}
                      </button>
                      {todosExpanded && (
                        <ul className="todo-list fade-scroll wb-todos-scroll">
                          {st.todos.map((t, idx) => (
                            <li key={`${idx}:${t.text}`} className="todo-item todo-done">
                              <span className="todo-ind" aria-hidden="true">✓</span>
                              <span className="todo-text">{t.text}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </>
                  ) : (
                    <ul className="todo-list fade-scroll wb-todos-scroll">
                      {st.todos.map((t, idx) => {
                        const isDone = t.status === "done";
                        const isProg = t.status === "in_progress" || t.status === "in-progress";
                        const rowCls = isDone
                          ? "todo-item todo-done"
                          : isProg
                            ? "todo-item todo-in-progress"
                            : "todo-item todo-pending";
                        return (
                          <li key={`${idx}:${t.text}`} className={rowCls}>
                            <span className="todo-ind" aria-hidden="true">{isDone ? "✓" : isProg ? "●" : "○"}</span>
                            <span
                              className={`badge st-${isDone ? "done" : isProg ? "waiting" : "idle"}`}
                            >
                              {isDone
                                ? "done"
                                : isProg
                                  ? "in progress"
                                  : String(t.status || "pending").replace(/_/g, " ")}
                            </span>
                            <span className="todo-text">{t.text}</span>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </>
              )}
            </div>
          </section>

          <section className="wb-rail-section">
            <h3 className="wb-rail-title">Sprite / VM</h3>
            <div className="body wb-sprite-row">
              <span>{st.provider || "No provider recorded"}</span>
              <span aria-hidden="true">·</span>
              <span>{st.live ? "Live VM" : zombie ? "No live VM" : "Historical"}</span>
              {st.environment && (
                <>
                  <span aria-hidden="true">·</span>
                  {st.environment !== "default" ? (
                    <a
                      href={`/environments/${encodeURIComponent(st.environment)}`}
                      title={`Open environment ${st.environment}`}
                    >
                      {st.environment}
                    </a>
                  ) : (
                    <span>{st.environment}</span>
                  )}
                </>
              )}
            </div>
          </section>

          <section className="wb-rail-section">
            <h3 className="wb-rail-title">Session details</h3>
            <div className="body">
              <dl className="rail-kv">
                <div className="rail-kv-row">
                  <dt>Session</dt>
                  <dd className="mono small" title={sessionId}>{shortId}</dd>
                </div>
                {st.project && (
                  <div className="rail-kv-row">
                    <dt>Project</dt>
                    <dd>{st.project}</dd>
                  </div>
                )}
                {st.environment && (
                  <div className="rail-kv-row">
                    <dt>Environment</dt>
                    <dd>
                      {st.environment !== "default" ? (
                        <a
                          href={`/environments/${encodeURIComponent(st.environment)}`}
                          title={`Open environment ${st.environment}`}
                        >
                          {st.environment}
                        </a>
                      ) : (
                        <span>{st.environment}</span>
                      )}
                    </dd>
                  </div>
                )}
                {st.provider && (
                  <div className="rail-kv-row">
                    <dt>Provider</dt>
                    <dd>{st.provider}</dd>
                  </div>
                )}
                {st.kind && (
                  <div className="rail-kv-row">
                    <dt>Kind</dt>
                    <dd>{st.kind}</dd>
                  </div>
                )}
                <div className="rail-kv-row">
                  <dt>Status</dt>
                  <dd>{String(st.status || "").replace(/_/g, " ")}</dd>
                </div>
                {st.created_at && (
                  <div className="rail-kv-row">
                    <dt>Started</dt>
                    <dd>
                      <TimeDisplay iso={st.created_at} includeRelative />
                    </dd>
                  </div>
                )}
                {finishIso && (
                  <div className="rail-kv-row">
                    <dt>Finished</dt>
                    <dd>
                      <TimeDisplay iso={finishIso} includeRelative />
                    </dd>
                  </div>
                )}
                {runtimeText && (
                  <div className="rail-kv-row">
                    <dt>Runtime</dt>
                    <dd>{runtimeText}</dd>
                  </div>
                )}
                <div className="rail-kv-row">
                  <dt>Last activity</dt>
                  <dd>
                    <TimeDisplay iso={st.last_activity_at} includeRelative />
                  </dd>
                </div>
                <div className="rail-kv-row">
                  <dt>Events</dt>
                  <dd>{st.event_count}</dd>
                </div>
              </dl>
            </div>
          </section>

          <section className="wb-rail-section">
            <h3 className="wb-rail-title">Vault secrets</h3>
            <div className="body">
              {st.environment ? (
                <p className="muted small">
                  Secret names bound to environment{" "}
                  {st.environment !== "default" ? (
                    <a
                      href={`/environments/${encodeURIComponent(st.environment)}`}
                      title={`Open environment ${st.environment}`}
                    >
                      {st.environment}
                    </a>
                  ) : (
                    <span>{st.environment}</span>
                  )}{" "}
                  reach this session through the vault pull.
                </p>
              ) : (
                <p className="muted small">No environment is bound to this session.</p>
              )}
            </div>
          </section>

        </aside>
      </div>
    </div>
  );
}





