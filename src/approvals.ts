import type { Approval, Ledger } from "./ledger.ts";
import { noTape, type Decision, type Tape } from "./tape.ts";
import { formatIssues, ToolError, type Tool, type ToolContext } from "./tool.ts";

export interface DecideOptions<App> {
  ledger: Ledger;
  tools: Tool<App>[];
  app: App;
  tape?: Tape;
}

export type DecisionInput = Omit<Decision, "step">;

/**
 * Approves (optionally with edits to the tool's editable fields) or rejects a queued tool call.
 *
 * The approval is claimed first, so two people deciding at once cannot both run the tool. An
 * approval runs the tool's check again on the final input, against the state of the world now,
 * because things change between queueing and deciding (a supplier answers, a person edits the
 * draft). Then the tool runs. The decision goes to the ledger, on the run that queued it, and to
 * the tape, so a replay makes the same decision.
 */
export async function decide<App>(
  approvalId: string,
  input: DecisionInput,
  opts: DecideOptions<App>,
): Promise<Approval> {
  const { ledger, app } = opts;
  const tape = opts.tape ?? noTape;
  const approval = ledger.approval(approvalId);
  const tool = opts.tools.find((t) => t.name === approval.tool);
  if (!tool)
    throw new Error(`Approval ${approvalId} is for ${approval.tool}, which this agent no longer has.`);

  const proposed = JSON.parse(approval.input) as Record<string, unknown>;
  const edits = input.action === "approve" ? (input.input ?? {}) : {};
  const locked = Object.keys(edits).filter((k) => !(tool.editable ?? []).includes(k));
  if (locked.length) {
    const allowed = tool.editable?.length
      ? `; editable fields: ${tool.editable.join(", ")}`
      : "; it has no editable fields";
    throw new Error(`${tool.name} does not allow editing ${locked.join(", ")}${allowed}.`);
  }
  const parsed = tool.input.safeParse({ ...proposed, ...edits });
  if (!parsed.success)
    throw new Error(`The edited ${tool.name} input is invalid: ${formatIssues(parsed.error)}`);
  const edited = JSON.stringify(parsed.data) !== JSON.stringify(tool.input.parse(proposed));

  if (!ledger.claimApproval(approvalId)) {
    const now = ledger.approval(approvalId);
    throw new Error(
      now.status === "deciding"
        ? `Approval ${approvalId} is being decided by someone else.`
        : `Approval ${approvalId} was already ${now.status} by ${now.decided_by ?? "someone"}.`,
    );
  }

  try {
    if (input.action === "reject") {
      tape.decision({ step: approval.step, ...input });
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

    const ctx: ToolContext<App> = {
      app,
      runId: approval.run_id,
      model: () =>
        Promise.reject(new Error("Approved actions run without a model; do the model work before queueing.")),
    };
    if (tool.check) {
      try {
        await tool.check(parsed.data, ctx);
      } catch (error) {
        if (error instanceof ToolError)
          throw new Error(`Cannot approve: ${error.message} Reject it, or let the agent draft it again.`);
        throw error;
      }
    }

    tape.decision({ step: approval.step, ...input });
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
  } catch (error) {
    ledger.releaseApproval(approvalId);
    throw error;
  }
}
