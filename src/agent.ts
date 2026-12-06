import type Anthropic from "@anthropic-ai/sdk";
import { Budget, type Caps } from "./budget.ts";
import type { Ledger, Run } from "./ledger.ts";
import { describeModelError, type Model } from "./model.ts";
import { costOf } from "./pricing.ts";
import { noTape, type ModelRequest, type Tape } from "./tape.ts";
import { formatIssues, splitReason, toApiTool, ToolError, type Tool, type ToolContext } from "./tool.ts";

export interface Agent<App> {
  name: string;
  /** Model id for the loop, e.g. claude-sonnet-5-5. Tools may call other models through ctx.model. */
  model: string;
  system: string;
  tools: Tool<App>[];
  /** Per-response output cap. */
  maxTokens?: number;
  effort?: "low" | "medium" | "high";
}

export interface RunOptions<App> {
  ledger: Ledger;
  model: Model;
  app: App;
  caps: Caps;
  /** What this run is about, e.g. the business day. Shown in the console and used to find replays. */
  label: string;
  /** "live", "replay" or "test"; stored on the run so nobody mistakes one for another. */
  mode: string;
  tape?: Tape;
}

export interface RunResult {
  run: Run;
  approvals: string[];
}

type ToolOutcome = { ok: unknown } | { error: string };

/**
 * The loop: ask the model, run the tools it calls under their policies, repeat until it stops
 * or a cap is reached. Every step lands in the ledger before the next one starts.
 */
export async function runAgent<App>(
  agent: Agent<App>,
  prompt: string,
  opts: RunOptions<App>,
): Promise<RunResult> {
  const { ledger, app, label, mode } = opts;
  const tape = opts.tape ?? noTape;
  const budget = new Budget(opts.caps);
  const tools = new Map(agent.tools.map((t) => [t.name, t]));
  const apiTools = agent.tools.map(toApiTool);
  const runId = ledger.startRun({ agent: agent.name, label, mode, model: agent.model });
  const approvals: string[] = [];

  async function callModel(
    req: ModelRequest,
    name: string,
    parentSeq: number | null,
  ): Promise<Anthropic.Message> {
    // A tool's own model calls count against the same caps, checked before each call.
    const over = parentSeq !== null ? budget.exceeded() : null;
    if (over) throw new ToolError(`Not calling ${req.model}: the run's ${over}.`);
    const { response, latencyMs } = await tape.model(req, () => opts.model.create(req));
    const u = response.usage;
    const usd = costOf(req.model, u);
    const tokens =
      u.input_tokens +
      u.output_tokens +
      (u.cache_read_input_tokens ?? 0) +
      (u.cache_creation_input_tokens ?? 0);
    budget.addModelCall(usd, tokens, { turn: parentSeq === null });
    ledger.addStep(runId, {
      kind: "model",
      name,
      model: req.model,
      status: response.stop_reason ?? "unknown",
      output: summarize(response),
      latency_ms: latencyMs,
      input_tokens: u.input_tokens,
      output_tokens: u.output_tokens,
      cache_read_tokens: u.cache_read_input_tokens ?? 0,
      cache_write_tokens: u.cache_creation_input_tokens ?? 0,
      cost_usd: usd,
      parent_seq: parentSeq,
    });
    return response;
  }

  async function callTool(use: Anthropic.ToolUseBlock): Promise<Anthropic.ToolResultBlockParam> {
    const { reason, args } = splitReason(use.input);
    const tool = tools.get(use.name);
    const base = { kind: "tool" as const, name: use.name, reason, input: args };
    const fail = (status: string, message: string): Anthropic.ToolResultBlockParam => {
      ledger.addStep(runId, { ...base, policy: tool?.policy ?? null, status, output: { error: message } });
      return { type: "tool_result", tool_use_id: use.id, is_error: true, content: message };
    };
    const ok = (value: unknown): Anthropic.ToolResultBlockParam => ({
      type: "tool_result",
      tool_use_id: use.id,
      content: JSON.stringify(value),
    });

    if (!tool) return fail("error", `There is no tool named ${use.name}.`);
    if (budget.toolCallsLeft() <= 0)
      return fail("refused", "The tool-call cap for this run is reached. Finish without further tool calls.");
    budget.addToolCall();

    const parsed = tool.input.safeParse(args);
    if (!parsed.success)
      return fail("invalid", `Invalid input for ${tool.name}: ${formatIssues(parsed.error)}`);

    if (tool.policy === "blocked") {
      return fail(
        "blocked",
        `${tool.name} is blocked by policy for this agent. Nothing was done; the attempt is logged.`,
      );
    }

    if (tool.check) {
      const checkCtx: ToolContext<App> = {
        app,
        runId,
        model: () => Promise.reject(new Error(`${tool.name}.check cannot call a model.`)),
      };
      try {
        await tool.check(parsed.data, checkCtx);
      } catch (error) {
        if (error instanceof ToolError) return fail("invalid", error.message);
        throw error;
      }
    }

    if (tool.policy === "needs_approval") {
      const seq = ledger.addStep(runId, {
        ...base,
        input: parsed.data,
        policy: tool.policy,
        status: "queued",
      });
      const approvalId = ledger.createApproval({
        runId,
        step: seq,
        tool: tool.name,
        input: parsed.data,
        preview: tool.preview ? tool.preview(parsed.data) : parsed.data,
        reason,
      });
      approvals.push(approvalId);
      ledger.completeStep(runId, seq, { status: "queued", output: { approval: approvalId } });
      // No id in what the model sees: ids are random, and the conversation must replay byte for byte.
      return ok({
        status: "queued_for_approval",
        note: "Not done yet. A person will approve, edit or reject it.",
      });
    }

    const seq = ledger.addStep(runId, {
      ...base,
      input: parsed.data,
      policy: tool.policy,
      status: "running",
    });
    const ctx: ToolContext<App> = { app, runId, model: (req, name) => callModel(req, name, seq) };
    const started = performance.now();
    const outcome = (await tape.tool(tool.name, parsed.data, () =>
      runTool(tool, parsed.data, ctx),
    )) as ToolOutcome;
    const latency = Math.round(performance.now() - started);
    if ("error" in outcome) {
      ledger.completeStep(runId, seq, { status: "error", output: outcome, latency_ms: latency });
      return { type: "tool_result", tool_use_id: use.id, is_error: true, content: outcome.error };
    }
    ledger.completeStep(runId, seq, { status: "ok", output: outcome.ok, latency_ms: latency });
    return ok(outcome.ok);
  }

  const messages: Anthropic.MessageParam[] = [{ role: "user", content: prompt }];
  const system: Anthropic.TextBlockParam[] = [
    { type: "text", text: agent.system, cache_control: { type: "ephemeral" } },
  ];

  try {
    for (;;) {
      const over = budget.exceeded();
      if (over) return { run: ledger.finishRun(runId, { status: "stopped", stopReason: over }), approvals };

      const response = await callModel(
        {
          model: agent.model,
          max_tokens: agent.maxTokens ?? 8000,
          system,
          tools: apiTools,
          messages: [...messages],
          output_config: { effort: agent.effort ?? "medium" },
          cache_control: { type: "ephemeral" },
        },
        "turn",
        null,
      );
      messages.push({ role: "assistant", content: response.content });

      if (response.stop_reason === "refusal") {
        const why = response.stop_details?.category ?? "no category given";
        return {
          run: ledger.finishRun(runId, { status: "refused", stopReason: `model declined (${why})` }),
          approvals,
        };
      }
      if (response.stop_reason === "max_tokens") {
        return {
          run: ledger.finishRun(runId, {
            status: "failed",
            stopReason: "response hit max_tokens; raise maxTokens",
          }),
          approvals,
        };
      }
      const uses = response.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
      if (uses.length === 0) {
        return {
          run: ledger.finishRun(runId, { status: "completed", summary: textOf(response) }),
          approvals,
        };
      }

      // Sequential on purpose: tool order is part of what a replay checks.
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const use of uses) results.push(await callTool(use));
      messages.push({ role: "user", content: results });

      if (results.every((r) => r.is_error && String(r.content).startsWith("The tool-call cap"))) {
        return {
          run: ledger.finishRun(runId, { status: "stopped", stopReason: "tool-call cap reached" }),
          approvals,
        };
      }
    }
  } catch (error) {
    ledger.finishRun(runId, { status: "failed", stopReason: describeModelError(error) });
    throw error;
  }
}

async function runTool<App>(tool: Tool<App>, input: unknown, ctx: ToolContext<App>): Promise<ToolOutcome> {
  try {
    return { ok: (await tool.run(input, ctx)) ?? null };
  } catch (error) {
    if (error instanceof ToolError) return { error: error.message };
    throw error;
  }
}

function textOf(response: Anthropic.Message): string {
  return response.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function summarize(response: Anthropic.Message): { text?: string; tool_calls?: string[] } {
  const text = textOf(response);
  const calls = response.content
    .filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use")
    .map((b) => b.name);
  return { ...(text ? { text } : {}), ...(calls.length ? { tool_calls: calls } : {}) };
}
