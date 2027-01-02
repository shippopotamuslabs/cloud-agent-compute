// MCP server: the connector-facing surface.
//
// Implements the Model Context Protocol over stdio (newline-delimited
// JSON-RPC 2.0: initialize, tools/list, tools/call, ping) directly, with no
// SDK dependency — the daemon is deliberately dependency-light. Tool calls
// are thin wrappers over the Daemon; after every mutating call the daemon
// drains the event pump, so when a tool returns, its events are already
// persisted in the store.

import { createInterface } from "node:readline";
import { SESSION_OUTBOX_DIR, buildSessionOutboxGuidance } from "./artifact-outbox.js";
import {
  SessionCheckpointCreateError,
  SessionCheckpointStopError,
  type Daemon,
} from "./daemon.js";
import { ownerBreakglassPrincipal, type Principal } from "./principal.js";
import { VaultValidationError } from "./vault.js";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: number | string;
  method: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: "session.create",
    description:
      `Start a session on a named environment, in a named project. Returns the session_id, initial status ('running' for default, 'provisioning' while a named environment script replays asynchronously), outbox_dir ('${SESSION_OUTBOX_DIR}'), and outbox_guidance. ${buildSessionOutboxGuidance()} Pass title with a short plain-language name for the work (shown in the dashboard instead of the raw session id).`,
    inputSchema: {
      type: "object",
      properties: {
        environment: { type: "string", description: "Environment name (default: 'default')" },
        project: { type: "string", description: "Project name (default: 'default')" },
        provider: { type: "string", description: "Provider override: 'local' or 'sprites'" },
        branch: { type: "string", description: "Optional branch to check out on a fresh or branch start for a repo-bound environment" },
        checkpoint_id: { type: "string", description: "Optional session checkpoint id to restore directly; returns checkpoint_expired or checkpoint_restore_failed instead of falling back" },
        title: { type: "string", description: "Short plain-language name for the work (default: unnamed)" },
      },
    },
  },
  {
    name: "session.exec",
    description: "Run a shell command in the session workspace. Set background=true to detach and get a process_id.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        command: { type: "string" },
        timeout_ms: { type: "number" },
        background: { type: "boolean" },
      },
      required: ["session_id", "command"],
    },
  },
  {
    name: "session.read",
    description:
      "Read a file from the session workspace (path relative to the workspace). Pass content_encoding='base64' for binary files: the result is the exact file bytes as base64 text.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        path: { type: "string" },
        content_encoding: {
          type: "string",
          description: "Return encoding: 'base64' returns the exact file bytes as base64 text (binary route). Absent returns the file as text.",
        },
      },
      required: ["session_id", "path"],
    },
  },
  {
    name: "session.write",
    description: `Write a file in the session workspace (path relative to the workspace). For binary deliverables (.docx, .xlsx, images), pass the bytes as base64 with content_encoding='base64' and the exact bytes land in the file. ${buildSessionOutboxGuidance()}`,
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        path: { type: "string" },
        content: { type: "string" },
        content_encoding: {
          type: "string",
          description: "Content encoding: 'base64' decodes content and writes the exact bytes (binary route). Absent writes content as UTF-8 text.",
        },
      },
      required: ["session_id", "path", "content"],
    },
  },
  {
    name: "session.edit",
    description: "Replace the first exact occurrence of old_text with new_text in a workspace file.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        path: { type: "string" },
        old_text: { type: "string" },
        new_text: { type: "string" },
      },
      required: ["session_id", "path", "old_text", "new_text"],
    },
  },
  {
    name: "session.process_list",
    description: "List background processes started in the session, with running state.",
    inputSchema: { type: "object", properties: { session_id: { type: "string" } }, required: ["session_id"] },
  },
  {
    name: "session.process_log",
    description: "Read the captured output log of a background process.",
    inputSchema: {
      type: "object",
      properties: { session_id: { type: "string" }, process_id: { type: "string" }, lines: { type: "number" } },
      required: ["session_id", "process_id"],
    },
  },
  {
    name: "session.process_kill",
    description: "Terminate a background process (its whole process group).",
    inputSchema: {
      type: "object",
      properties: { session_id: { type: "string" }, process_id: { type: "string" } },
      required: ["session_id", "process_id"],
    },
  },
  {
    name: "session.set_todos",
    description: "Set/replace the session todo list (rendered by the dashboard; emits todos.updated).",
    inputSchema: {
      type: "object",
      properties: { session_id: { type: "string" }, todos: { type: "array", items: {} } },
      required: ["session_id", "todos"],
    },
  },
  {
    name: "session.post_message",
    description: "Post a narrative update to the session feed (emits message.posted).",
    inputSchema: {
      type: "object",
      properties: { session_id: { type: "string" }, text: { type: "string" } },
      required: ["session_id", "text"],
    },
  },
  {
    name: "session.set_waiting",
    description:
      "Phase 4: put the session into the WAITING state because Tensor is blocked on Sean (a decision or an approval). Emits session.waiting with the question; the fold exposes it as state.waiting, the dashboard shows the question prominently, and the wake engine records a wake for the hook. Resume is explicit: call session.clear_waiting when Sean has answered — no other tool call clears waiting implicitly.",
    inputSchema: {
      type: "object",
      properties: { session_id: { type: "string" }, question: { type: "string" } },
      required: ["session_id", "question"],
    },
  },
  {
    name: "session.clear_waiting",
    description:
      "Phase 4: leave the waiting state (emits session.resumed; status returns to running and state.waiting clears). Call this once Sean has answered the question passed to session.set_waiting.",
    inputSchema: { type: "object", properties: { session_id: { type: "string" } }, required: ["session_id"] },
  },
  {
    name: "session.complete",
    description:
      "Phase 4: mark the session's work COMPLETE (emits session.completed; folded status becomes 'done', or 'completing' while captured outbox artifacts await acknowledgment, the last ack releases it to 'done'). This is the terminal-outcome marker that distinguishes finished work from an abandoned session, session.stop alone only records 'stopped'. Completion records a wake for the hook. It does not tear the session down; call session.stop afterwards as usual.",
    inputSchema: {
      type: "object",
      properties: { session_id: { type: "string" }, summary: { type: "string" } },
      required: ["session_id"],
    },
  },
  {
    name: "session.fail",
    description:
      "Phase 4: mark the session's work FAILED (emits session.failed; folded status becomes 'failed', or 'completing' while captured outbox artifacts await acknowledgment, the last ack releases it to 'failed'). Records a wake for the hook. Does not tear the session down; call session.stop afterwards if the workspace should be destroyed.",
    inputSchema: {
      type: "object",
      properties: { session_id: { type: "string" }, error: { type: "string" } },
      required: ["session_id"],
    },
  },
  {
    name: "session.get_state",
    description:
      "Return the session's folded state, derived purely from its persisted event log: status, environment, project, current todos (with per-item status), message feed, tool-call timeline (durations + exit status), processes, intent notes, and last activity time. Works for live and stopped sessions.",
    inputSchema: { type: "object", properties: { session_id: { type: "string" } }, required: ["session_id"] },
  },
  {
    name: "session.list",
    description: "List every session for the tenant with its folded status (status, environment, project, last activity).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "checkpoint.list",
    description:
      "List session checkpoints for the acting tenant, newest first. Filters optionally by environment, branch, and include_expired (default false).",
    inputSchema: {
      type: "object",
      properties: {
        environment: { type: "string", description: "Optional environment name filter" },
        branch: { type: ["string", "null"], description: "Optional git branch filter; null selects checkpoints with no branch" },
        include_expired: { type: "boolean", description: "Include expired checkpoints when true (default: false)" },
      },
    },
  },
  {
    name: "session.stop",
    description:
      "End a live session: captures and verifies a session checkpoint when supported, destroys the workspace, records stopped state, and settles metering.",
    inputSchema: { type: "object", properties: { session_id: { type: "string" } }, required: ["session_id"] },
  },
  {
    name: "env.setup_start",
    description:
      "Phase 3: start a SETUP session for a named environment-to-be (e.g. 'stratum-android') on a naked workspace. The setup session gets the normal session.* tools plus the env.* setup tools; run sessions cannot call the setup tools. Returns the setup session_id.",
    inputSchema: {
      type: "object",
      properties: {
        environment: { type: "string", description: "Name of the environment to build" },
        provider: { type: "string", description: "Provider override: 'local' or 'sprites'" },
        repo: {
          type: "string",
          description:
            "Optional GitHub repo slug like owner/name to bind at creation. Requires a connected GitHub App installation for the acting tenant (Account page GitHub section); the repo clones into each session workdir and settle diffs capture against its HEAD.",
        },
      },
      required: ["environment"],
    },
  },
  {
    name: "env.set_script",
    description:
      "Phase 3 (setup sessions only): record/replace the environment's setup script — the readable, re-runnable record of what the environment contains. Each call records a new script revision (history is kept and readable via env.get). Changing the script returns the environment to draft and voids any outstanding approval.",
    inputSchema: {
      type: "object",
      properties: { session_id: { type: "string" }, script: { type: "string" } },
      required: ["session_id", "script"],
    },
  },
  {
    name: "env.request_approval",
    description:
      "Phase 3 (setup sessions only): mark the environment pending_approval with the current setup script attached. Sean approves or rejects in the dashboard; Tensor cannot approve its own setup.",
    inputSchema: { type: "object", properties: { session_id: { type: "string" } }, required: ["session_id"] },
  },
  {
    name: "env.publish",
    description:
      "Phase 3 (setup sessions only): start asynchronous clean-room verification for an approved environment on a fresh disposable VM. Returns promptly in 'publishing' status; verification runs in the daemon and records env.published or env.publish_failed (both wake the driver).",
    inputSchema: { type: "object", properties: { session_id: { type: "string" } }, required: ["session_id"] },
  },
  {
    name: "env.recapture_checkpoint",
    description:
      "Phase 3: start asynchronous checkpoint recapture for a published environment (CAC-112): clean-room replay of the already-published script, then checkpoint capture through the publish path. No script change, no new approval, no version bump. Returns promptly in 'publishing' status; completion lands as env.published with the same version — poll env.get for published_checkpoint_ref or last_checkpoint_error.",
    inputSchema: {
      type: "object",
      properties: { environment: { type: "string" } },
      required: ["environment"],
    },
  },
  {
    name: "env.list",
    description: "Phase 3: list all environments with folded status (draft / pending_approval / approved / publishing / published), published version, and current script revision.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "env.get",
    description: "Phase 3: full folded state of one environment: status, published version, published script, current setup script, last publish error, and script history.",
    inputSchema: {
      type: "object",
      properties: { environment: { type: "string" } },
      required: ["environment"],
    },
  },
] as const;

function textResult(value: unknown, isError = false): Record<string, unknown> {
  return {
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

export class McpServer {
  constructor(private daemon: Daemon) {}

  /**
   * Default principal for a request with no explicit principal: the owner
   * break-glass principal for the daemon tenant. Break-glass construction
   * site: stdio runs under the existing local-trust boundary, and the
   * HTTP transport calls this only after MCP bearer success.
   */
  defaultPrincipal(): Principal {
    return ownerBreakglassPrincipal(this.daemon.tenantId);
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    principal?: Principal,
  ): Promise<Record<string, unknown>> {
    const d = this.daemon;
    // Acting principal for every tool in this call: the transport-supplied
    // principal, or the break-glass default at this boundary (stdio local
    // trust; HTTP calls only after MCP bearer success). Tool arguments
    // never carry a tenant.
    const acting = principal ?? this.defaultPrincipal();
    const sid = () => {
      const s = args.session_id;
      if (typeof s !== "string" || !s) throw new Error("session_id is required");
      return s;
    };
    try {
      switch (name) {
        case "session.create": {
          try {
            const r = await d.createSession({
              environment: args.environment as string | undefined,
              project: args.project as string | undefined,
              provider: args.provider as string | undefined,
              branch: args.branch as string | undefined,
              checkpoint_id: args.checkpoint_id as string | undefined,
              title: args.title as string | undefined,
              principal: acting,
            });
            return textResult(r);
          } catch (err) {
            if (err instanceof SessionCheckpointCreateError) {
              return textResult(
                {
                  ok: false,
                  code: err.code,
                  error: err.message,
                  ...(err.checkpointId ? { checkpoint_id: err.checkpointId } : {}),
                  ...(err.expiresAt ? { expires_at: err.expiresAt } : {}),
                },
                true,
              );
            }
            throw err;
          }
        }
        case "session.exec": {
          const agent = await d.withLiveAgent(sid(), acting);
          const r = await agent.exec(String(args.command ?? ""), {
            timeout_ms: args.timeout_ms as number | undefined,
            background: args.background as boolean | undefined,
          });
          await d.flushEvents();
          return textResult(r);
        }
        case "session.read": {
          const r = await (await d.withLiveAgent(sid(), acting)).read(String(args.path ?? ""), {
            content_encoding: args.content_encoding as string | undefined,
          });
          await d.flushEvents();
          return textResult(r);
        }
        case "session.write": {
          await (await d.withLiveAgent(sid(), acting)).write(String(args.path ?? ""), String(args.content ?? ""), {
            content_encoding: args.content_encoding as string | undefined,
          });
          await d.flushEvents();
          return textResult({ ok: true, path: args.path });
        }
        case "session.edit": {
          await (await d.withLiveAgent(sid(), acting)).edit(String(args.path ?? ""), String(args.old_text ?? ""), String(args.new_text ?? ""));
          await d.flushEvents();
          return textResult({ ok: true, path: args.path });
        }
        case "session.process_list": {
          const r = await (await d.withLiveAgent(sid(), acting)).processList();
          await d.flushEvents();
          return textResult(r);
        }
        case "session.process_log": {
          const r = await (await d.withLiveAgent(sid(), acting)).processLog(String(args.process_id ?? ""), args.lines as number | undefined);
          await d.flushEvents();
          return textResult(r);
        }
        case "session.process_kill": {
          await (await d.withLiveAgent(sid(), acting)).processKill(String(args.process_id ?? ""));
          await d.flushEvents();
          return textResult({ ok: true, process_id: args.process_id });
        }
        case "session.set_todos": {
          const todos = Array.isArray(args.todos) ? args.todos : [];
          (await d.withLiveAgent(sid(), acting)).setTodos(todos);
          await d.flushEvents();
          return textResult({ ok: true, count: todos.length });
        }
        case "session.post_message": {
          (await d.withLiveAgent(sid(), acting)).postMessage(String(args.text ?? ""));
          await d.flushEvents();
          return textResult({ ok: true });
        }
        case "session.set_waiting": {
          const ev = await d.setWaiting(sid(), String(args.question ?? ""), acting);
          return textResult({ ok: true, type: ev.type, seq: ev.seq });
        }
        case "session.clear_waiting": {
          const ev = await d.clearWaiting(sid(), acting);
          return textResult({ ok: true, type: ev.type, seq: ev.seq });
        }
        case "session.complete": {
          const ev = await d.completeSession(sid(), acting, args.summary as string | undefined);
          return textResult({ ok: true, type: ev.type, seq: ev.seq });
        }
        case "session.fail": {
          const ev = await d.failSession(sid(), acting, args.error as string | undefined);
          return textResult({ ok: true, type: ev.type, seq: ev.seq });
        }
        case "session.get_state": {
          const state = d.getState(sid(), acting);
          if (!state) return textResult(`unknown session ${String(args.session_id)}`, true);
          return textResult(state);
        }
        case "session.list": {
          const sessions = d.listSessionStates(acting).map((s) => ({
            session_id: s.session_id,
            kind: s.kind,
            status: s.status,
            environment: s.environment,
            project: s.project,
            provider: s.provider,
            title: s.title ?? null,
            branch: s.branch ?? null,
            created_at: s.created_at,
            last_activity_at: s.last_activity_at,
            event_count: s.event_count,
          }));
          return textResult(sessions);
        }
        case "checkpoint.list": {
          const environment =
            args.environment === undefined
              ? undefined
              : typeof args.environment === "string"
                ? args.environment
                : (() => {
                    throw new Error("environment must be a string");
                  })();
          const branch =
            args.branch === undefined
              ? undefined
              : args.branch === null
                ? null
                : typeof args.branch === "string"
                  ? args.branch
                  : (() => {
                      throw new Error("branch must be a string or null");
                    })();
          const includeExpired =
            args.include_expired === undefined
              ? false
              : typeof args.include_expired === "boolean"
                ? args.include_expired
                : (() => {
                    throw new Error("include_expired must be a boolean");
                  })();
          return textResult(
            d.listSessionCheckpoints(acting, { environment, branch, includeExpired }),
          );
        }
        case "session.stop": {
          try {
            const result = await d.checkpointStopSession(sid(), "manual", acting);
            return textResult({
              ok: true,
              stopped: args.session_id,
              status: result.status,
              checkpoint_id: result.checkpoint_id,
              expires_at: result.expires_at,
            });
          } catch (err) {
            if (err instanceof SessionCheckpointStopError) {
              return textResult(
                { ok: false, error: err.message, code: err.code, session_id: err.sessionId },
                true,
              );
            }
            throw err;
          }
        }
        case "env.setup_start": {
          // ENC-1023: a GitHub-bound create by a tenant that is not
          // connected (or whose refresh failed) answers with a fresh
          // connect URL only — never tokens, never upstream errors.
          const effectiveRepo = (typeof args.repo === "string" && args.repo.trim() !== "") || (typeof args.environment === "string" && d.store.getEnvironment(acting.tenantId, args.environment)?.repo);
          if (effectiveRepo) {
            let connectUrl: string | null;
            try {
              connectUrl = await d.githubConnectUrlIfRequired(acting);
            } catch (err) {
              // ENC-1338: minting the connect URL now resolves the app
              // slug through a live GitHub call. Its uniform validation
              // failure (GitHub unreachable, app misconfigured) keeps
              // the structured sign-in-required answer — with no URL to
              // offer — instead of raw upstream error text.
              if (!(err instanceof VaultValidationError)) throw err;
              return textResult({ error: "github sign-in required" }, true);
            }
            if (connectUrl !== null) return textResult({ error: "github sign-in required", connect_url: connectUrl }, true);
          }
          const r = await d.startSetupSession({
            environment: String(args.environment ?? ""),
            provider: args.provider as string | undefined,
            repo: args.repo,
            principal: acting,
          });
          return textResult(r);
        }
        case "env.set_script": {
          const r = await d.setEnvScript(sid(), String(args.script ?? ""), acting);
          return textResult(r);
        }
        case "env.request_approval": {
          const r = await d.requestEnvApproval(sid(), acting);
          return textResult(r);
        }
        case "env.publish": {
          const r = await d.publishEnvironment(sid(), acting);
          return textResult(r);
        }
        case "env.recapture_checkpoint": {
          const envName = typeof args.environment === "string" ? args.environment : "";
          const r = await d.recaptureEnvironmentCheckpoint(envName, acting);
          return textResult(r);
        }
        case "env.list": {
          const envs = d.listEnvironmentStates(acting).map((e) => ({
            name: e.name,
            status: e.status,
            provider: e.provider,
            version: e.version,
            checkpoint_ref: e.checkpoint_ref,
            script_revision: e.script_revision,
            script_sha256: e.script_sha256,
            published_script_revision: e.published_script_revision,
            published_script_sha256: e.published_script_sha256,
            published_checkpoint_ref: e.published_checkpoint_ref,
            published_checkpoint_source_ref: e.published_checkpoint_source_ref,
            published_checkpoint_sha256: e.published_checkpoint_sha256,
            published_checkpoint_revision: e.published_checkpoint_revision,
            publishing: e.publishing,
            last_publish_error: e.last_publish_error,
            last_checkpoint_error: e.last_checkpoint_error,
            setup_session_id: e.setup_session_id,
            repo: e.repo,
            curated: e.curated,
            display_name: e.display_name,
            description: e.description,
            owner_tenant_id: e.owner_tenant_id,
            updated_at: e.updated_at,
          }));
          return textResult(envs);
        }
        case "env.get": {
          const name = typeof args.environment === "string" ? args.environment : typeof args.name === "string" ? args.name : "";
          const state = d.getEnvironmentState(name, acting);
          if (!state) return textResult(`unknown environment ${name}`, true);
          return textResult(state);
        }
        default:
          return textResult(`unknown tool: ${name}`, true);
      }
    } catch (err) {
      return textResult(err instanceof Error ? err.message : String(err), true);
    }
  }

  /**
   * Handle one JSON-RPC request; null means "notification, no reply".
   * Shared by the stdio and HTTP transports. The optional principal is the
   * acting principal for every tool call; when omitted, the break-glass
   * default applies at this transport boundary (stdio local trust).
   */
  async handleJsonRpc(
    req: JsonRpcRequest,
    principal?: Principal,
  ): Promise<Record<string, unknown> | null> {
    const { id, method, params } = req;
    if (id === undefined) return null; // notification: nothing to answer
    switch (method) {
      case "initialize":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: (params?.protocolVersion as string) ?? "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "cloud-agent-compute", version: "0.1.0" },
            instructions: buildSessionOutboxGuidance(),
          },
        };
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
      case "tools/call": {
        const name = String(params?.name ?? "");
        const args = (params?.arguments as Record<string, unknown>) ?? {};
        const result = await this.callTool(name, args, principal);
        return { jsonrpc: "2.0", id, result };
      }
      default:
        return { jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } };
    }
  }

  /** Serve MCP over stdio until stdin closes. */
  async serveStdio(): Promise<void> {
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let req: JsonRpcRequest;
      try {
        req = JSON.parse(trimmed) as JsonRpcRequest;
      } catch {
        continue;
      }
      const res = await this.handleJsonRpc(req);
      if (res) process.stdout.write(JSON.stringify(res) + "\n");
    }
  }
}
