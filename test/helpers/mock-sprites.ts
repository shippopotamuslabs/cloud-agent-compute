// Shared mock Sprites API server for provider and daemon tests
// (ENC-1123 review). The generation surface has exactly one definition
// here: the create response's `backend`, the single-sprite read, the
// Sprites 1 stack's plain-text 404, the sprite list, and sprite
// deletion. A backend value or API-shape change lands in this file
// instead of every suite's private copy. Suites keep their stateful
// routes (checkpoint, fork, exec, fs) in `extra`, and their failure
// toggles in closures over the option callbacks.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { SpritesProvider } from "../../src/providers/sprites.js";

export interface SeenSpritesRequest {
  method: string;
  url: string;
  auth: string | undefined;
  version: string | string[] | undefined;
  body: string;
}

export interface MockSpritesContext {
  req: IncomingMessage;
  res: ServerResponse;
  body: string;
  url: URL;
  parts: string[];
  sendJson: (code: number, obj: unknown) => void;
}

export interface MockSpritesOptions {
  /**
   * `backend` reported by POST /v1/sprites: a fixed string, a function
   * reading live per-test state, or null to omit the field entirely
   * (the create response names no generation). Default "sprites_2".
   */
  createBackend?: string | null | (() => string | null);
  /** Raw body for POST /v1/sprites instead of the JSON sprite object
   * (a non-JSON create response). `onCreate` still fires. */
  createRawBody?: string | (() => string);
  /**
   * `backend` for GET /v1/sprites/{name}: a fixed string, or a lookup
   * returning the backend, undefined for the default ("sprites_2"), or
   * null for a JSON 404 (no such sprite).
   */
  spriteBackend?: string | ((name: string) => string | null | undefined);
  /** Names whose single-sprite GET answers the Sprites 1 stack's plain-text 404. */
  plain404Sprites?: readonly string[];
  onCreate?: (name: string) => void;
  onDeleteSprite?: (name: string) => void;
  /** Names for GET /v1/sprites; omit to leave the list route to `extra`. */
  listNames?: () => string[];
  /** Every route the shared surface does not own. Return true when handled. */
  extra?: (ctx: MockSpritesContext) => boolean | Promise<boolean>;
}

export interface MockSpritesServer {
  server: Server;
  port: number;
  baseUrl: string;
  seen: SeenSpritesRequest[];
  provider: SpritesProvider;
  close: () => Promise<void>;
}

/**
 * Apply one exec-channel bootstrap-file delivery command
 * (ENC-1125) to a mock sprite's file map: the provider delivers
 * files as base64 chunks (`printf '%s' '<b64>' | base64 -d > 'path'`
 * for the first chunk, `>>` for the rest), wrapped in the exec
 * channel's own mkdir/cd prefix. Returns true when the shell was a
 * delivery chunk for the map to record. The chmod command that
 * finishes a delivery is not a chunk and returns false.
 */
export function applyExecFileDelivery(files: Map<string, string>, shell: string): boolean {
  const m = /printf '%s' '([A-Za-z0-9+/=]*)' \| base64 -d (>>?) '([^']+)'/.exec(shell);
  if (!m) return false;
  const decoded = Buffer.from(m[1], "base64").toString("utf8");
  if (m[2] === ">") files.set(m[3], decoded);
  else files.set(m[3], (files.get(m[3]) ?? "") + decoded);
  return true;
}

/** Serialize events as an NDJSON body: one JSON value per line. */
export function ndjson(events: unknown[]): string {
  return events.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

/**
 * Build a Sprites 2 exec response body (NDJSON events): an
 * exec_status event, one base64 output event per chunk, and the
 * final exec event carrying the exit status (ENC-1126).
 */
export function ndjsonExec(chunks: { stdout?: string; stderr?: string }, exitCode: number): string {
  const events: unknown[] = [{ type: "exec_status", status: "running" }];
  if (chunks.stdout) {
    events.push({ type: "stdout", data: Buffer.from(chunks.stdout, "utf8").toString("base64"), encoding: "base64" });
  }
  if (chunks.stderr) {
    events.push({ type: "stderr", data: Buffer.from(chunks.stderr, "utf8").toString("base64"), encoding: "base64" });
  }
  events.push({ type: "exec", exit_status: exitCode });
  return ndjson(events);
}

/**
 * The fields an exec request body carries, from one parse: the shell
 * (argv[2] of the Sprites 2 JSON body, ["bash", "-c", shell]) and the
 * `timeout_ms`. Empty shell and null timeout when the body does not
 * parse or carries neither.
 */
export function parseExecBody(body: string): { shell: string; timeoutMs: number | null } {
  try {
    const parsed = JSON.parse(body) as { argv?: unknown; timeout_ms?: unknown };
    return {
      shell: Array.isArray(parsed.argv) && typeof parsed.argv[2] === "string" ? parsed.argv[2] : "",
      timeoutMs: typeof parsed.timeout_ms === "number" ? parsed.timeout_ms : null,
    };
  } catch {
    return { shell: "", timeoutMs: null };
  }
}

/** The shell an exec request body carries. */
export function execShellFromBody(body: string): string {
  return parseExecBody(body).shell;
}

/** The `timeout_ms` an exec request body carries, or null when absent/unparseable. */
export function execTimeoutFromBody(body: string): number | null {
  return parseExecBody(body).timeoutMs;
}

export async function startMockSpritesServer(opts: MockSpritesOptions = {}): Promise<MockSpritesServer> {
  const seen: SeenSpritesRequest[] = [];
  const resolveCreateBackend = (): string | null =>
    typeof opts.createBackend === "function"
      ? opts.createBackend()
      : opts.createBackend === undefined
        ? "sprites_2"
        : opts.createBackend;
  const resolveSpriteBackend = (name: string): string | null | undefined =>
    typeof opts.spriteBackend === "function" ? opts.spriteBackend(name) : opts.spriteBackend;

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      void (async () => {
        const body = Buffer.concat(chunks).toString("utf8");
        seen.push({
          method: req.method!,
          url: req.url!,
          auth: req.headers.authorization,
          version: req.headers["sprites-api-version"],
          body,
        });
        const url = new URL(req.url!, "http://127.0.0.1");
        const parts = url.pathname.split("/").filter(Boolean);
        const sendJson = (code: number, obj: unknown) => {
          res.statusCode = code;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify(obj));
        };
        const isSpritePath = parts[0] === "v1" && parts[1] === "sprites";

        if (req.method === "POST" && url.pathname === "/v1/sprites") {
          const name = (JSON.parse(body) as { name: string }).name;
          opts.onCreate?.(name);
          if (opts.createRawBody !== undefined) {
            res.statusCode = 200;
            res.setHeader("Content-Type", "text/plain");
            res.end(typeof opts.createRawBody === "function" ? opts.createRawBody() : opts.createRawBody);
            return;
          }
          const backend = resolveCreateBackend();
          sendJson(200, {
            id: "spr_test",
            name,
            status: "running",
            ...(backend !== null ? { backend } : {}),
          });
          return;
        }
        if (req.method === "GET" && isSpritePath && parts.length === 3) {
          const name = decodeURIComponent(parts[2]);
          if ((opts.plain404Sprites ?? []).includes(name)) {
            // The Sprites 1 stack's answer to a Sprites 2 route.
            res.statusCode = 404;
            res.setHeader("Content-Type", "text/plain");
            res.end("404 page not found");
            return;
          }
          const backend = resolveSpriteBackend(name);
          if (backend === null) {
            sendJson(404, { error: { code: "not_found", message: "sprite not found" } });
            return;
          }
          sendJson(200, { name, backend: backend ?? "sprites_2" });
          return;
        }
        if (req.method === "GET" && url.pathname === "/v1/sprites" && opts.listNames) {
          sendJson(200, { sprites: opts.listNames().map((name) => ({ name })), org: null });
          return;
        }
        if (req.method === "DELETE" && isSpritePath && parts.length === 3) {
          opts.onDeleteSprite?.(decodeURIComponent(parts[2]));
          res.statusCode = 204;
          res.end();
          return;
        }
        if (opts.extra && (await opts.extra({ req, res, body, url, parts, sendJson }))) return;
        sendJson(404, { error: { code: "not_found", message: "not found" } });
      })();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    server,
    port,
    baseUrl,
    seen,
    provider: new SpritesProvider({ token: "test-token", baseUrl }),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
