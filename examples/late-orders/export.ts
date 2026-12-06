import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EvalReport } from "../../src/eval.ts";
import type { Workspace } from "./day.ts";

/** Writes everything the static console needs as JSON files. */
export function exportForConsole(ws: Workspace, out: string, meta: { source: "test-model" | "recorded"; label: string }, evalReport: EvalReport): void {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, "runs"), { recursive: true });
  const parse = (s: string | null) => (s === null ? null : JSON.parse(s));
  const runs = ws.ledger.runs({ agent: "late-orders" });

  const days = runs.map((run) => {
    const steps = ws.ledger.steps(run.id).map((s) => ({ ...s, input: parse(s.input), output: parse(s.output) }));
    const approvals = ws.ledger.approvals({ runId: run.id }).map((a) => ({ ...a, input: parse(a.input), preview: parse(a.preview), final_input: parse(a.final_input), result: parse(a.result) }));
    const report = ws.store.report(run.label);
    writeFileSync(join(out, "runs", `${run.label}.json`), JSON.stringify({ run, steps, approvals, report }));
    return {
      day: run.label,
      run_id: run.id,
      status: run.status,
      model: run.model,
      cost_usd: run.cost_usd,
      tokens: run.input_tokens + run.output_tokens + run.cache_read_tokens + run.cache_write_tokens,
      turns: run.turns,
      tool_calls: run.tool_calls,
      drafts: approvals.length,
      updates: ws.store.events({ day: run.label }).length,
      flags: ws.store.flags({ day: run.label }).length,
      late: (report as { totals?: { late: number } } | null)?.totals?.late ?? null,
    };
  });

  writeFileSync(join(out, "eval.json"), JSON.stringify(evalReport));
  writeFileSync(
    join(out, "manifest.json"),
    JSON.stringify({ agent: "late-orders", source: meta.source, label: meta.label, generated_at: new Date().toISOString(), days }, null, 2),
  );
}
