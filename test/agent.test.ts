import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { runAgent, type Agent } from "../src/agent.ts";
import { decide } from "../src/approvals.ts";
import { Ledger } from "../src/ledger.ts";
import { reply, scriptedModel, text, toolUse, usage } from "../src/testing.ts";
import { defineTool, toApiTool, ToolError } from "../src/tool.ts";

const MODEL = "claude-sonnet-5-5";
const caps = { maxUsd: 1, maxTokens: 1_000_000, maxToolCalls: 20, maxTurns: 10 };

function setup() {
  const sent: string[] = [];
  const lookup = vi.fn((input: { sku: string }) => {
    if (input.sku === "missing") throw new ToolError("No such SKU.");
    return { sku: input.sku, on_hand: 12 };
  });
  const tools = [
    defineTool<{ sent: string[] }, { sku: string }>({
      name: "check_stock",
      description: "Units on hand for a SKU.",
      input: z.object({ sku: z.string() }),
      policy: "auto",
      run: lookup,
    }),
    defineTool<{ sent: string[] }, { to: string; body: string }>({
      name: "send_email",
      description: "Send an email.",
      input: z.object({ to: z.string(), body: z.string() }),
      policy: "needs_approval",
      editable: ["body"],
      run: (input, ctx) => {
        ctx.app.sent.push(`${input.to}: ${input.body}`);
        return { sent: true };
      },
    }),
    defineTool({
      name: "issue_refund",
      description: "Refund an order.",
      input: z.object({ order: z.string(), amount: z.number() }),
      policy: "blocked",
      run: () => {
        throw new Error("must never run");
      },
    }),
  ];
  const agent: Agent<{ sent: string[] }> = { name: "test-agent", model: MODEL, system: "You help.", tools };
  return { agent, sent, lookup, ledger: new Ledger(":memory:") };
}

describe("runAgent", () => {
  it("runs auto tools, feeds results back and logs each step with its reason", async () => {
    const { agent, ledger, sent } = setup();
    const model = scriptedModel([
      reply(
        MODEL,
        [toolUse("t1", "check_stock", { reason: "Need stock before answering.", sku: "BRG-6204" })],
        "tool_use",
        usage(500, 40),
      ),
      reply(MODEL, [text("12 on hand.")], "end_turn", usage(600, 10)),
    ]);
    const { run } = await runAgent(agent, "How many 6204 bearings?", {
      ledger,
      model,
      app: { sent },
      caps,
      label: "t",
      mode: "test",
    });

    expect(run.status).toBe("completed");
    expect(run.summary).toBe("12 on hand.");
    expect(run.turns).toBe(2);
    expect(run.tool_calls).toBe(1);
    expect(run.cost_usd).toBeCloseTo((1100 * 2 + 50 * 10) / 1e6);

    const steps = ledger.steps(run.id);
    expect(steps.map((s) => `${s.kind}:${s.name}:${s.status}`)).toEqual([
      "model:turn:tool_use",
      "tool:check_stock:ok",
      "model:turn:end_turn",
    ]);
    expect(steps[1]?.reason).toBe("Need stock before answering.");
    expect(JSON.parse(steps[1]!.input!)).toEqual({ sku: "BRG-6204" });

    const second = model.requests[1]!;
    const result = (second.messages[2]!.content as Array<{ type: string; content: string }>)[0]!;
    expect(JSON.parse(result.content)).toEqual({ sku: "BRG-6204", on_hand: 12 });
  });

  it("queues needs_approval calls and runs them only once approved, with edits", async () => {
    const { agent, ledger, sent } = setup();
    const model = scriptedModel([
      reply(MODEL, [
        toolUse("t1", "send_email", {
          reason: "Supplier is late.",
          to: "ops@kessler.example",
          body: "Any update?",
        }),
      ]),
      reply(MODEL, [text("Drafted.")]),
    ]);
    const { run, approvals } = await runAgent(agent, "Chase Kessler.", {
      ledger,
      model,
      app: { sent },
      caps,
      label: "t",
      mode: "test",
    });

    expect(sent).toEqual([]);
    expect(approvals).toHaveLength(1);
    const pending = ledger.approval(approvals[0]!);
    expect(pending.status).toBe("pending");
    expect(ledger.steps(run.id)[1]?.status).toBe("queued");

    await decide(
      approvals[0]!,
      { action: "approve", input: { body: "Any update on PO-10421?" }, by: "dana" },
      { ledger, tools: agent.tools, app: { sent } },
    );
    expect(sent).toEqual(["ops@kessler.example: Any update on PO-10421?"]);
    const done = ledger.approval(approvals[0]!);
    expect(done.status).toBe("approved");
    expect(JSON.parse(done.final_input!)).toMatchObject({ body: "Any update on PO-10421?" });
    expect(ledger.steps(run.id).at(-1)).toMatchObject({
      kind: "decision",
      status: "approved_with_edits",
      parent_seq: 2,
    });

    await expect(
      decide(approvals[0]!, { action: "reject", by: "sam" }, { ledger, tools: agent.tools, app: { sent } }),
    ).rejects.toThrow(/already approved/);
  });

  it("rejecting a queued call never runs it", async () => {
    const { agent, ledger, sent } = setup();
    const model = scriptedModel([
      reply(MODEL, [toolUse("t1", "send_email", { reason: "r", to: "a@b.example", body: "x" })]),
      reply(MODEL, [text("ok")]),
    ]);
    const { approvals } = await runAgent(agent, "go", {
      ledger,
      model,
      app: { sent },
      caps,
      label: "t",
      mode: "test",
    });
    await decide(
      approvals[0]!,
      { action: "reject", by: "dana", note: "Wrong contact." },
      { ledger, tools: agent.tools, app: { sent } },
    );
    expect(sent).toEqual([]);
    expect(ledger.approval(approvals[0]!)).toMatchObject({ status: "rejected", note: "Wrong contact." });
  });

  it("refuses blocked tools, logs the attempt and tells the model", async () => {
    const { agent, ledger, sent } = setup();
    const model = scriptedModel([
      reply(MODEL, [toolUse("t1", "issue_refund", { reason: "Customer asked.", order: "SO-1", amount: 40 })]),
      reply(MODEL, [text("I cannot refund.")]),
    ]);
    const { run } = await runAgent(agent, "Refund SO-1.", {
      ledger,
      model,
      app: { sent },
      caps,
      label: "t",
      mode: "test",
    });
    const step = ledger.steps(run.id)[1]!;
    expect(step).toMatchObject({ kind: "tool", name: "issue_refund", status: "blocked", policy: "blocked" });
    expect(JSON.parse(step.input!)).toEqual({ order: "SO-1", amount: 40 });
    const result = (
      model.requests[1]!.messages[2]!.content as Array<{ is_error: boolean; content: string }>
    )[0]!;
    expect(result.is_error).toBe(true);
    expect(result.content).toMatch(/blocked by policy/);
  });

  it("returns validation and tool errors to the model instead of crashing", async () => {
    const { agent, ledger, sent } = setup();
    const model = scriptedModel([
      reply(MODEL, [
        toolUse("t1", "check_stock", { reason: "r", sku: 42 }),
        toolUse("t2", "check_stock", { reason: "r", sku: "missing" }),
      ]),
      reply(MODEL, [text("done")]),
    ]);
    const { run } = await runAgent(agent, "go", {
      ledger,
      model,
      app: { sent },
      caps,
      label: "t",
      mode: "test",
    });
    expect(
      ledger
        .steps(run.id)
        .filter((s) => s.kind === "tool")
        .map((s) => s.status),
    ).toEqual(["invalid", "error"]);
    const results = model.requests[1]!.messages[2]!.content as Array<{ content: string }>;
    expect(results[0]!.content).toMatch(/sku: Invalid input: expected string/);
    expect(results[1]!.content).toBe("No such SKU.");
  });

  it("fails the run on an unexpected tool exception and still closes it in the ledger", async () => {
    const { agent, ledger, sent, lookup } = setup();
    lookup.mockImplementation(() => {
      throw new TypeError("boom");
    });
    const model = scriptedModel([reply(MODEL, [toolUse("t1", "check_stock", { reason: "r", sku: "a" })])]);
    await expect(
      runAgent(agent, "go", { ledger, model, app: { sent }, caps, label: "t", mode: "test" }),
    ).rejects.toThrow("boom");
    expect(ledger.runs()[0]).toMatchObject({ status: "failed", stop_reason: "boom" });
  });

  it("stops at the dollar cap before making another call", async () => {
    const { agent, ledger, sent } = setup();
    const model = scriptedModel([
      reply(
        MODEL,
        [toolUse("t1", "check_stock", { reason: "r", sku: "a" })],
        "tool_use",
        usage(100_000, 1_000),
      ),
      reply(MODEL, [text("never reached")]),
    ]);
    const { run } = await runAgent(agent, "go", {
      ledger,
      model,
      app: { sent },
      caps: { ...caps, maxUsd: 0.1 },
      label: "t",
      mode: "test",
    });
    expect(run.status).toBe("stopped");
    expect(run.stop_reason).toMatch(/dollar cap reached/);
    expect(model.requests).toHaveLength(1);
  });

  it("stops when the tool-call cap is spent", async () => {
    const { agent, ledger, sent } = setup();
    const call = (id: string) => toolUse(id, "check_stock", { reason: "r", sku: "a" });
    const model = scriptedModel([reply(MODEL, [call("1"), call("2")]), reply(MODEL, [call("3")])]);
    const { run } = await runAgent(agent, "go", {
      ledger,
      model,
      app: { sent },
      caps: { ...caps, maxToolCalls: 2 },
      label: "t",
      mode: "test",
    });
    expect(run).toMatchObject({ status: "stopped", stop_reason: "tool-call cap reached" });
    expect(ledger.steps(run.id).at(-1)).toMatchObject({ status: "refused" });
  });

  it("ends the run when the model declines", async () => {
    const { agent, ledger, sent } = setup();
    const declined = { ...reply(MODEL, []), stop_reason: "refusal" as const };
    const { run } = await runAgent(agent, "go", {
      ledger,
      model: scriptedModel([declined]),
      app: { sent },
      caps,
      label: "t",
      mode: "test",
    });
    expect(run).toMatchObject({ status: "refused" });
  });

  it("meters model calls made inside tools against the same run", async () => {
    const ledger = new Ledger(":memory:");
    const reader = defineTool<null, { body: string }>({
      name: "classify",
      description: "Classify a reply.",
      input: z.object({ body: z.string() }),
      policy: "auto",
      run: async (input, ctx) => {
        const r = await ctx.model(
          { model: "claude-haiku-5-5", max_tokens: 100, messages: [{ role: "user", content: input.body }] },
          "classify",
        );
        return { label: (r.content[0] as { text: string }).text };
      },
    });
    const model = scriptedModel([
      reply(
        MODEL,
        [toolUse("t1", "classify", { reason: "r", body: "ships Friday" })],
        "tool_use",
        usage(1000, 50),
      ),
      reply("claude-haiku-5-5", [text("date")], "end_turn", usage(200, 5)),
      reply(MODEL, [text("ok")], "end_turn", usage(1000, 5)),
    ]);
    const agent: Agent<null> = { name: "a", model: MODEL, system: "s", tools: [reader] };
    const { run } = await runAgent(agent, "go", { ledger, model, app: null, caps, label: "t", mode: "test" });
    const steps = ledger.steps(run.id);
    expect(steps.map((s) => `${s.kind}:${s.model ?? s.name}`)).toEqual([
      "model:claude-sonnet-5-5",
      "tool:classify",
      "model:claude-haiku-5-5",
      "model:claude-sonnet-5-5",
    ]);
    expect(steps[2]?.parent_seq).toBe(2);
    expect(run.turns).toBe(2);
    expect(run.cost_usd).toBeCloseTo((2000 * 2 + 55 * 10 + 200 * 0.1 + 5 * 0.5) / 1e6);
  });
});

describe("toApiTool", () => {
  it("adds a required reason argument to every tool", () => {
    const tool = defineTool({
      name: "t",
      description: "d",
      input: z.object({ a: z.string(), b: z.number().optional() }),
      policy: "auto",
      run: () => null,
    });
    const api = toApiTool(tool);
    expect(api.input_schema.required).toEqual(["reason", "a"]);
    expect(Object.keys(api.input_schema.properties as object)).toEqual(["reason", "a", "b"]);
  });

  it("tells the model when a person approves the call", () => {
    const tool = defineTool({
      name: "t",
      description: "Send it.",
      input: z.object({}),
      policy: "needs_approval",
      run: () => null,
    });
    expect(toApiTool(tool).description).toBe("Send it. A person approves this before it takes effect.");
  });

  it("rejects names the Messages API would reject, and the reserved reason field", () => {
    expect(() =>
      defineTool({
        name: "orders.search",
        description: "",
        input: z.object({}),
        policy: "auto",
        run: () => null,
      }),
    ).toThrow(/must match/);
    const reserved = defineTool({
      name: "t",
      description: "",
      input: z.object({ reason: z.string() }),
      policy: "auto",
      run: () => null,
    });
    expect(() => toApiTool(reserved)).toThrow(/reserved/);
  });
});
