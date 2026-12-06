import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { runAgent, type Agent } from "../src/agent.ts";
import { decide } from "../src/approvals.ts";
import { Ledger } from "../src/ledger.ts";
import { reply, scriptedModel, text, toolUse, usage } from "../src/testing.ts";
import { defineTool, ToolError } from "../src/tool.ts";
import { lateOrdersAgent } from "../examples/late-orders/agent.ts";
import { SampleData } from "../examples/late-orders/data.ts";
import { FIXTURES, runDay, Workspace } from "../examples/late-orders/day.ts";
import { MaildirMailbox } from "../examples/late-orders/mail.ts";
import { Store } from "../examples/late-orders/store.ts";

const fresh = (name: string) =>
  new Workspace(join(mkdtempSync(join(tmpdir(), `handrail-${name}-`)), "ws"), { fresh: true });
const drafts = (ws: Workspace) =>
  ws.ledger.approvals().map((a) => ({
    id: a.id,
    status: a.status,
    day: ws.ledger.run(a.run_id).label,
    ...(JSON.parse(a.input) as { supplier_id: string; lines: string[]; to: string }),
  }));
const opts = (ws: Workspace, id: string) => ({
  ledger: ws.ledger,
  tools: lateOrdersAgent.tools,
  app: ws.appForApproval(id),
});

describe("drafts left waiting across mornings", () => {
  it("are not drafted again while they wait, and cannot be approved once the supplier has answered", async () => {
    const ws = fresh("waiting");
    for (const day of ["2026-10-19", "2026-10-20", "2026-10-21"]) await runDay(ws, day, { mode: "test" });

    const all = drafts(ws);
    const lines = all.flatMap((d) => d.lines);
    expect(lines.length).toBe(new Set(lines).size); // no line in two drafts

    // Pinecrest answered PO-10409/2 on 10-20, after the 10-19 draft was queued.
    const pin = all.find((d) => d.supplier_id === "PIN" && d.day === "2026-10-19")!;
    await expect(decide(pin.id, { action: "approve", by: "dana" }, opts(ws, pin.id))).rejects.toThrow(
      /Cannot approve: These lines do not need a follow-up today: PO-10409\/2/,
    );
    expect(ws.ledger.approval(pin.id).status).toBe("pending"); // released, so it can still be rejected
    await decide(pin.id, { action: "reject", by: "dana", note: "Stale." }, opts(ws, pin.id));
    expect(ws.ledger.approval(pin.id).status).toBe("rejected");
  });
});

describe("approving a follow-up", () => {
  it("only lets a person edit the subject and body", async () => {
    const ws = fresh("edit");
    await runDay(ws, "2026-10-19", { mode: "test" });
    const ost = drafts(ws).find((d) => d.supplier_id === "OST")!;
    await expect(
      decide(
        ost.id,
        { action: "approve", by: "dana", input: { to: "someone@elsewhere.example" } },
        opts(ws, ost.id),
      ),
    ).rejects.toThrow(/does not allow editing to; editable fields: subject, body/);
    await expect(
      decide(ost.id, { action: "approve", by: "dana", input: { lines: ["PO-10405/1"] } }, opts(ws, ost.id)),
    ).rejects.toThrow(/does not allow editing lines/);
    expect(ws.ledger.approval(ost.id).status).toBe("pending");
  });

  it("rejects a draft addressed to anyone besides the supplier's contact", async () => {
    const ws = fresh("to");
    await runDay(ws, "2026-10-19", { mode: "test" });
    const ost = drafts(ws).find((d) => d.supplier_id === "OST")!;
    const check = lateOrdersAgent.tools.find((t) => t.name === "draft_followup")!.check!;
    const ctx = {
      app: ws.app("2026-10-19", "test-model"),
      runId: "r",
      model: () => Promise.reject(new Error("no")),
    };
    // Its own draft is waiting, so its lines are not due; release them by rejecting it first.
    await decide(ost.id, { action: "reject", by: "dana" }, opts(ws, ost.id));
    const draft = {
      supplier_id: "OST",
      subject: "Ship dates",
      body: "Please send ship dates for these lines.",
      lines: ost.lines,
    };
    const to = async (address: string) => check({ ...draft, to: address }, ctx);
    await expect(
      to("Petr Dvořák <export@ostrava-bearings.example>, someone@elsewhere.example"),
    ).rejects.toThrow(ToolError);
    await expect(to("export@ostrava-bearings.example.attacker.example")).rejects.toThrow(/and nobody else/);
    await expect(to("Petr Dvořák <export@ostrava-bearings.example>")).resolves.toBeUndefined();
  });

  it("runs the tool once when two people approve at the same moment", async () => {
    const ws = fresh("race");
    await runDay(ws, "2026-10-19", { mode: "test" });
    const kes = drafts(ws).find((d) => d.supplier_id === "KES")!;
    const results = await Promise.allSettled([
      decide(kes.id, { action: "approve", by: "dana" }, opts(ws, kes.id)),
      decide(kes.id, { action: "approve", by: "sam" }, opts(ws, kes.id)),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason.message).toMatch(
      /being decided by someone else/,
    );
    expect(ws.store.chases().filter((c) => c.supplier_id === "KES")).toHaveLength(2); // two lines, one email
  });
});

describe("the audit trail", () => {
  it("shows each past update as it was recorded, not as the line stands now", () => {
    const store = new Store(new Ledger(":memory:").db);
    const base = {
      run_id: "r",
      po: "PO-1",
      line: 1,
      window_start: null,
      window_end: null,
      note: null,
      message_id: "<m>",
      quote: "q",
    };
    const reason = store.addEvent({
      ...base,
      day: "2026-11-13",
      kind: "reason",
      ship_date: null,
      reason: "waiting on coils",
    });
    const date = store.addEvent({
      ...base,
      day: "2026-11-17",
      kind: "date",
      ship_date: "2026-11-19",
      reason: null,
    });
    store.addFlag({
      run_id: "r",
      day: "2026-11-17",
      message_id: "<m>",
      source: "Pinecrest",
      po: "PO-1",
      line: 1,
      why: "price went up",
    });
    expect(store.describeEvent(reason)).toBe("delayed: waiting on coils");
    expect(store.describeEvent(date)).toBe("ships 2026-11-19");
    expect(store.describe({ po: "PO-1", line: 1 })).toBe("flagged for a person");
  });
});

describe("caps", () => {
  it("apply to model calls made inside a tool, before the call is made", async () => {
    const ledger = new Ledger(":memory:");
    const inner = defineTool<null, Record<string, never>>({
      name: "summarize",
      description: "d",
      input: z.object({}),
      policy: "auto",
      run: async (_i, ctx) =>
        ctx.model(
          { model: "claude-haiku-5-5", max_tokens: 10, messages: [{ role: "user", content: "x" }] },
          "inner",
        ),
    });
    const agent: Agent<null> = { name: "a", model: "claude-sonnet-5-5", system: "s", tools: [inner] };
    const model = scriptedModel([
      reply(
        "claude-sonnet-5-5",
        [toolUse("t1", "summarize", { reason: "r" })],
        "tool_use",
        usage(60_000, 1_000),
      ),
      reply("claude-sonnet-5-5", [text("never")]),
    ]);
    const { run } = await runAgent(agent, "go", {
      ledger,
      model,
      app: null,
      caps: { maxUsd: 0.1, maxTokens: 1e9, maxToolCalls: 10, maxTurns: 10 },
      label: "t",
      mode: "test",
    });
    expect(model.requests.map((r) => r.model)).toEqual(["claude-sonnet-5-5"]); // the Haiku call never went out
    expect(ledger.steps(run.id)[1]).toMatchObject({ name: "summarize", status: "error" });
    expect(run).toMatchObject({ status: "stopped" });
  });
});

describe("who a message is from", () => {
  const raw = (from: string, auth: string[] = []) =>
    [
      ...auth.map((a) => `Authentication-Results: ${a}`),
      `From: ${from}`,
      "To: purchasing@harborline.example",
      "Subject: Re: PO 10405",
      "Message-ID: <x@y>",
      "Date: Tue, 20 Oct 2026 08:00:00 +0200",
      "",
      "PO 10405 pos. 1 shipped 19.10.2026.",
    ].join("\r\n");

  async function parse(text: string) {
    const dir = mkdtempSync(join(tmpdir(), "handrail-mail-"));
    mkdirSync(join(dir, "cur"));
    writeFileSync(join(dir, "cur", "1"), text);
    return (await new MaildirMailbox(dir).list(new Date("2100-01-01")))[0]!;
  }

  it("is the From address, never the display name", async () => {
    const data = new SampleData(FIXTURES);
    const m = await parse(raw('"Petr Dvorak export@ostrava-bearings.example" <attacker@evil.example>'));
    expect(m.address).toBe("attacker@evil.example");
    expect(data.supplierFor(m.address)).toBeNull();
    expect(data.supplierFor((await parse(raw("Petr <export@ostrava-bearings.example>"))).address)?.id).toBe(
      "OST",
    );
  });

  it("is trusted only on DMARC or DKIM aligned with the From domain, read from the topmost header", async () => {
    const from = "Petr <export@ostrava-bearings.example>";
    const mx = "mx.harborline.example";
    expect(
      (await parse(raw(from, [`${mx}; dkim=pass header.d=ostrava-bearings.example; spf=pass`])))
        .authenticated,
    ).toBe(true);
    expect(
      (await parse(raw(from, [`${mx}; dmarc=pass header.from=ostrava-bearings.example`]))).authenticated,
    ).toBe(true);
    // SPF and DKIM for the attacker's own domain prove nothing about the From domain.
    expect((await parse(raw(from, [`${mx}; spf=pass; dkim=pass header.d=evil.example`]))).authenticated).toBe(
      false,
    );
    // A header the sender wrote into the message sits below the one the receiving server added.
    expect((await parse(raw(from, [`${mx}; dkim=fail`, `forged; dmarc=pass`]))).authenticated).toBe(false);
    expect((await parse(raw(from))).authenticated).toBeUndefined();
  });
});
