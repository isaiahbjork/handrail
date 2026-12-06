import type { Approval, Ledger } from "./ledger.ts";
import { noTape, type Decision, type Tape } from "./tape.ts";
import { formatIssues, ToolError, type Tool } from "./tool.ts";

export interface DecideOptions<App> {
  ledger: Ledger;
  tools: Tool<App>[];
  app: App;
  tape?: Tape;
}

export type DecisionInput = Omit<Decision, "step">;

/**
 * Approves (optionally with an edited input) or rejects a queued tool call. Approving runs the
 * tool now, with the final input. The decision is written to the ledger, on the run that queued
 * it, and to the tape, so a replay makes the same decision.
 */
export async function decide<App>(approvalId: string, input: DecisionInput, opts: DecideOptions<App>): Promise<Approval> {
  const { ledger, app } = opts;
  const tape = opts.tape ?? noTape;
  const approval = ledger.approval(approvalId);
  if (approval.status !== "pending") {
    throw new Error(`Approval ${approvalId} was already ${approval.status} by ${approval.decided_by ?? "someone"}.`);
  }
  const tool = opts.tools.find((t) => t.name === approval.tool);
  if (!tool) throw new Error(`Approval ${approvalId} is for ${approval.tool}, which this agent no longer has.`);

  const proposed = JSON.parse(approval.input) as Record<string, unknown>;
  const finalInput = input.action === "approve" && input.input ? { ...proposed, ...input.input } : proposed;
  const parsed = tool.input.safeParse(finalInput);
  if (!parsed.success) throw new Error(`The edited ${tool.name} input is invalid: ${formatIssues(parsed.error)}`);

  tape.decision({ step: approval.step, ...input });
  const edited = input.action === "approve" && JSON.stringify(parsed.data) !== JSON.stringify(proposed);

  if (input.action === "reject") {
    ledger.decideApproval(approvalId, { status: "rejected", by: input.by, note: input.note });
    ledger.addStep(approval.run_id, {
      kind: "decision",
      name: tool.name,
      status: "rejected",
      reason: input.note ?? null,
      input: { approval: approvalId, by: input.by },
      parent_seq: approval.step,
    });
    return ledger.approval(approvalId);
  }

  const ctx = {
    app,
    runId: approval.run_id,
    model: () => Promise.reject(new Error("Approved actions run without a model; do the model work before queueing.")),
  };
  const outcome = (await tape.tool(tool.name, parsed.data, async () => {
    try {
      return { ok: (await tool.run(parsed.data, ctx)) ?? null };
    } catch (error) {
      if (error instanceof ToolError) return { error: error.message };
      throw error;
    }
  })) as { ok: unknown } | { error: string };
  if ("error" in outcome) throw new Error(`${tool.name} failed after approval: ${outcome.error}`);

  ledger.decideApproval(approvalId, {
    status: "approved",
    finalInput: edited ? parsed.data : undefined,
    by: input.by,
    note: input.note,
    result: outcome.ok,
  });
  ledger.addStep(approval.run_id, {
    kind: "decision",
    name: tool.name,
    status: edited ? "approved_with_edits" : "approved",
    reason: input.note ?? null,
    input: { approval: approvalId, by: input.by, ...(edited ? { edited: parsed.data } : {}) },
    output: outcome.ok,
    parent_seq: approval.step,
  });
  return ledger.approval(approvalId);
}
