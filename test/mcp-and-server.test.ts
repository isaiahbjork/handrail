import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { beforeAll, describe, expect, it } from "vitest";
import { decide } from "../src/approvals.ts";
import { createApp } from "../src/server.ts";
import { lateOrdersAgent } from "../examples/late-orders/agent.ts";
import { loadOperator, runDay, Workspace } from "../examples/late-orders/day.ts";
import { createOrdersServer } from "../examples/late-orders/mcp.ts";

let ws: Workspace;
let client: Client;

beforeAll(async () => {
  ws = new Workspace(join(mkdtempSync(join(tmpdir(), "handrail-mcp-")), "ws"), { fresh: true });
  // Eleven days decided from operator.yaml, then a twelfth left waiting for a person.
  const days = ws.data.days().slice(0, 12);
  for (const day of days.slice(0, 11)) await runDay(ws, day, { mode: "test", operator: loadOperator() });
  await runDay(ws, days[11]!, { mode: "test" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createOrdersServer(ws.data, ws.store, "2026-11-04").connect(a);
  client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(b);
}, 60_000);

const call = async (name: string, args: Record<string, unknown>) => {
  const r = await client.callTool({ name, arguments: args });
  return { isError: r.isError, body: JSON.parse((r.content as Array<{ text: string }>)[0]!.text) };
};

describe("orders MCP server", () => {
  it("exposes three read-only tools and nothing that writes", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "orders_late_for_customer",
      "orders_line_history",
      "orders_search",
    ]);
    expect(
      tools.every((t) => t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint === false),
    ).toBe(true);
  });

  it("answers which of Acme's lines are late, with the supplier's latest update", async () => {
    const { body } = await call("orders_late_for_customer", { customer: "acme" });
    expect(body.customers).toEqual(["Acme Fabrication"]);
    expect(body.late_lines.map((l: { line: string }) => l.line)).toContain("PO-10430/1");
    const split = body.late_lines.find((l: { line: string }) => l.line === "PO-10430/1");
    expect(split.supplier_update).toMatch(/^ships 2026-11-09/);
  });

  it("returns a line's history with the quoted sentence behind each update", async () => {
    const { body } = await call("orders_line_history", { line: "PO-10412/1" });
    expect(body.follow_ups[0].day).toBe("2026-10-19");
    expect(body.supplier_updates[0].quote).toContain("will ship Thursday 10/22");
  });

  it("says plainly when a customer or line does not exist", async () => {
    expect((await call("orders_late_for_customer", { customer: "Initech" })).isError).toBe(true);
    expect((await call("orders_line_history", { line: "PO-99999/1" })).body.error).toMatch(/No line/);
  });
});

describe("console server", () => {
  it("needs the bearer token to decide an approval, then runs the approved tool", async () => {
    const pending = ws.ledger.approvals({ status: "pending" })[0]!;
    const { app, token } = createApp({
      ledger: ws.ledger,
      token: "t0ken-for-tests",
      decide: (id, input) =>
        decide(id, input, { ledger: ws.ledger, tools: lateOrdersAgent.tools, app: ws.appForApproval(id) }),
    });
    const post = (headers: Record<string, string>) =>
      app.request(`/api/approvals/${pending.id}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ action: "approve", by: "dana" }),
      });

    expect((await post({})).status).toBe(401);
    expect((await post({ authorization: "Bearer wrong-token-xx" })).status).toBe(401);
    const ok = await post({ authorization: `Bearer ${token}` });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { status: string }).status).toBe("approved");
    expect((await post({ authorization: `Bearer ${token}` })).status).toBe(409);

    const auth = { headers: { authorization: `Bearer ${token}` } };
    expect((await app.request("/api/runs")).status).toBe(401); // company data needs the token too
    const runs = (await (await app.request("/api/runs", auth)).json()) as unknown[];
    expect(runs).toHaveLength(12);
    expect((await app.request("/api/runs/run_nope", auth)).status).toBe(404);
    expect((await app.request("http://attacker.example/api/runs", auth)).status).toBe(403); // DNS rebinding
  });
});
