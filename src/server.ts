import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { relative } from "node:path";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { Approval, Ledger } from "./ledger.ts";
import type { DecisionInput } from "./approvals.ts";

/**
 * A small local server for the console: read the ledger, decide approvals, and (optionally)
 * expose an MCP endpoint. It binds to 127.0.0.1, refuses requests whose Host is not local (so a
 * web page cannot reach it through DNS rebinding), and every /api, /data and /mcp request needs
 * the bearer token. Only the console's static files are public.
 */
export interface ServerOptions {
  ledger: Ledger;
  decide(approvalId: string, input: DecisionInput): Promise<Approval>;
  /** Agent-specific read routes, e.g. the console's data. Mount them under /api or /data so they need the token. */
  routes?(app: Hono): void;
  /** Handles MCP over Streamable HTTP at /mcp. */
  mcp?(request: Request): Promise<Response>;
  /** Built console to serve at /. */
  staticDir?: string;
  token?: string;
}

const Decision = z.object({
  action: z.enum(["approve", "reject"]),
  input: z.record(z.string(), z.unknown()).optional(),
  note: z.string().max(2000).optional(),
  by: z.string().trim().min(1, "say who is deciding (by)").max(80),
});

export function createApp(opts: ServerOptions): { app: Hono; token: string } {
  const token = opts.token ?? randomBytes(18).toString("base64url");
  const app = new Hono();

  const authorized = (c: Context) => {
    const given = Buffer.from(c.req.header("authorization")?.replace(/^Bearer\s+/i, "") ?? "");
    const want = Buffer.from(token);
    return given.length === want.length && timingSafeEqual(given, want);
  };

  app.use("*", async (c, next) => {
    // The node adapter builds the URL from the Host header, so this rejects rebound hostnames.
    const host = new URL(c.req.url).hostname;
    if (!["127.0.0.1", "localhost", "[::1]"].includes(host))
      return c.json({ error: "This server only answers on localhost." }, 403);
    return next();
  });
  for (const path of ["/api/*", "/data/*", "/mcp"]) {
    app.use(path, async (c, next) =>
      authorized(c) ? next() : c.json({ error: "Missing or wrong bearer token." }, 401),
    );
  }

  app.get("/api/runs", (c) => c.json(opts.ledger.runs()));
  app.get("/api/runs/:id", (c) => {
    const id = c.req.param("id");
    if (!opts.ledger.runs().some((r) => r.id === id)) return c.json({ error: `No run ${id}.` }, 404);
    return c.json({
      run: opts.ledger.run(id),
      steps: opts.ledger.steps(id),
      approvals: opts.ledger.approvals({ runId: id }),
    });
  });
  app.get("/api/approvals", (c) => {
    const status = c.req.query("status") as Approval["status"] | undefined;
    return c.json(opts.ledger.approvals(status ? { status } : {}));
  });
  app.post("/api/approvals/:id", async (c) => {
    const parsed = Decision.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues.map((i) => i.message).join("; ") }, 400);
    try {
      return c.json(await opts.decide(c.req.param("id"), parsed.data));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 409);
    }
  });

  opts.routes?.(app);

  if (opts.mcp) {
    const mcp = opts.mcp;
    app.all("/mcp", (c) => mcp(c.req.raw));
  }

  app.onError((error, c) => c.json({ error: error.message }, 500));

  if (opts.staticDir && existsSync(opts.staticDir)) {
    const root = relative(process.cwd(), opts.staticDir);
    app.use("/*", serveStatic({ root }));
    app.get("*", serveStatic({ path: `${root}/index.html` }));
  }
  return { app, token };
}

export function startServer(opts: ServerOptions & { port: number }): {
  url: string;
  token: string;
  close(): void;
} {
  const { app, token } = createApp(opts);
  const server = serve({ fetch: app.fetch, port: opts.port, hostname: "127.0.0.1" });
  return { url: `http://127.0.0.1:${opts.port}`, token, close: () => server.close() };
}
