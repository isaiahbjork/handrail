import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { runAgent, type Agent } from "../src/agent.ts";
import { decide } from "../src/approvals.ts";
import { Ledger } from "../src/ledger.ts";
import { noModel } from "../src/model.ts";
import { readTape, recordTape, replayTape, ReplayDivergence } from "../src/tape.ts";
import { reply, scriptedModel, text, toolUse, usage } from "../src/testing.ts";
import { defineTool } from "../src/tool.ts";

const MODEL = "claude-sonnet-5-5";
const caps = { maxUsd: 1, maxTokens: 1_000_000, maxToolCalls: 20, maxTurns: 10 };

function agentWith(stock: Record<string, number>, outbox: string[], system = "You help."): Agent<null> {
  return {
    name: "t",
    model: MODEL,
    system,
    tools: [
      defineTool({
        name: "check_stock",
        description: "d",
        input: z.object({ sku: z.string() }),
        policy: "auto",
        run: (i: { sku: string }) => ({ on_hand: stock[i.sku] ?? 0 }),
      }),
      defineTool({
        name: "send_email",
        description: "d",
        input: z.object({ body: z.string() }),
        policy: "needs_approval",
        editable: ["body"],
        run: (i: { body: string }) => {
          outbox.push(i.body);
          return { sent: true };
        },
      }),
    ],
  };
}

const script = () =>
  scriptedModel([
    reply(MODEL, [toolUse("t1", "check_stock", { reason: "r", sku: "A" })], "tool_use", usage(900, 30)),
    reply(
      MODEL,
      [toolUse("t2", "send_email", { reason: "low stock", body: "Reorder A" })],
      "tool_use",
      usage(950, 30),
    ),
    reply(MODEL, [text("Queued a reorder.")], "end_turn", usage(990, 8)),
  ]);

async function recordRun(path: string) {
  const ledger = new Ledger(":memory:");
  const outbox: string[] = [];
  const agent = agentWith({ A: 2 }, outbox);
  const tape = recordTape(path, "day-1");
  const { run, approvals } = await runAgent(agent, "Check A.", {
    ledger,
    model: script(),
    app: null,
    caps,
    label: "day-1",
    mode: "live",
    tape,
  });
  await decide(
    approvals[0]!,
    { action: "approve", input: { body: "Reorder 50 of A" }, by: "dana" },
    { ledger, tools: agent.tools, app: null, tape },
  );
  tape.close();
  return { ledger, run, outbox };
}

async function replayRun(path: string, opts: { stock?: Record<string, number>; system?: string } = {}) {
  const ledger = new Ledger(":memory:");
  const outbox: string[] = [];
  const agent = agentWith(opts.stock ?? { A: 2 }, outbox, opts.system);
  const tape = replayTape(path);
  const { run, approvals } = await runAgent(agent, "Check A.", {
    ledger,
    model: noModel,
    app: null,
    caps,
    label: "day-1",
    mode: "replay",
    tape,
  });
  for (let d = tape.decision(); d; d = tape.decision()) {
    const approval = ledger.approvals({ runId: run.id }).find((a) => a.step === d.step)!;
    await decide(approval.id, d, { ledger, tools: agent.tools, app: null, tape });
  }
  tape.close();
  return { ledger, run, approvals, outbox };
}

// Approval ids are random per database; everything else must match exactly.
const anyId = (s: string | null) => s?.replace(/apr_[0-9a-f]+/g, "apr_*") ?? null;
const shape = (ledger: Ledger, runId: string) =>
  ledger.steps(runId).map(({ kind, name, status, reason, input, output, cost_usd }) => ({
    kind,
    name,
    status,
    reason,
    input: anyId(input),
    output: anyId(output),
    cost_usd,
  }));

describe("tapes", () => {
  it("records a run with its decisions and replays it exactly, with no model", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "handrail-")), "day-1.jsonl");
    const recorded = await recordRun(path);
    expect(readTape(path).map((e) => e.type)).toEqual([
      "header",
      "model",
      "tool",
      "model",
      "model",
      "decision",
      "tool",
    ]);

    const replayed = await replayRun(path);
    expect(shape(replayed.ledger, replayed.run.id)).toEqual(shape(recorded.ledger, recorded.run.id));
    expect(replayed.run.cost_usd).toBe(recorded.run.cost_usd);
    expect(replayed.outbox).toEqual(["Reorder 50 of A"]);
  });

  it("names what changed when the prompt no longer matches the recording", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "handrail-")), "day-1.jsonl");
    await recordRun(path);
    await expect(replayRun(path, { system: "You help, briefly." })).rejects.toThrow(
      new ReplayDivergence(1, "the system prompt changed"),
    );
  });

  it("catches a tool that now returns different data", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "handrail-")), "day-1.jsonl");
    await recordRun(path);
    await expect(replayRun(path, { stock: { A: 7 } })).rejects.toThrow(
      /check_stock returned different data than the recording/,
    );
  });
});

describe("tapes with several decisions", () => {
  it("replay a rejection followed by an approval on the same day", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "handrail-")), "day-2.jsonl");
    const twoDrafts = () =>
      scriptedModel([
        reply(MODEL, [
          toolUse("t1", "send_email", { reason: "r", body: "To Ostrava" }),
          toolUse("t2", "send_email", { reason: "r", body: "To Kessler" }),
        ]),
        reply(MODEL, [text("Two drafts queued.")]),
      ]);
    const run = async (mode: "record" | "replay") => {
      const ledger = new Ledger(":memory:");
      const outbox: string[] = [];
      const agent = agentWith({}, outbox);
      const tape = mode === "record" ? recordTape(path, "day-2") : replayTape(path);
      const model = mode === "record" ? twoDrafts() : noModel;
      const result = await runAgent(agent, "go", {
        ledger,
        model,
        app: null,
        caps,
        label: "day-2",
        mode,
        tape,
      });
      const opts = { ledger, tools: agent.tools, app: null, tape };
      if (mode === "record") {
        await decide(result.approvals[0]!, { action: "reject", by: "dana", note: "Not now." }, opts);
        await decide(result.approvals[1]!, { action: "approve", by: "dana" }, opts);
      } else {
        for (let d = tape.decision(); d; d = tape.decision()) {
          const approval = ledger.approvals({ runId: result.run.id }).find((a) => a.step === d.step)!;
          await decide(approval.id, d, opts);
        }
      }
      tape.close();
      return { statuses: ledger.approvals().map((a) => a.status), outbox };
    };
    const recorded = await run("record");
    expect(await run("replay")).toEqual(recorded);
    expect(recorded).toEqual({ statuses: ["rejected", "approved"], outbox: ["To Kessler"] });
  });
});
