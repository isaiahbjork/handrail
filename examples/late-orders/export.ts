import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EvalReport } from "../../src/eval.ts";
import type { Workspace } from "./day.ts";

/**
 * The console reads three shapes: a manifest, one file per day, and the eval report. `export`
 * writes them as static files for GitHub Pages; `serve` returns the same shapes live.
 */

export interface ConsoleMeta {
  source: "test-model" | "recorded" | "live";
  label: string;
  /** True when the console can send decisions to a server. */
  live: boolean;
}

const parse = (s: string | null) => (s === null ? null : (JSON.parse(s) as unknown));

export function consoleManifest(ws: Workspace, meta: ConsoleMeta) {
  const runs = ws.ledger.runs({ agent: "late-orders" });
  const days = runs.map((run) => {
    const report = ws.store.report<{ totals: { late: number } }>(run.label);
    return {
      day: run.label,
      run_id: run.id,
      status: run.status,
      model: run.model,
      cost_usd: run.cost_usd,
      tokens: run.input_tokens + run.output_tokens + run.cache_read_tokens + run.cache_write_tokens,
      turns: run.turns,
      tool_calls: run.tool_calls,
      updates: ws.store.events({ day: run.label }).length,
      flags: ws.store.flags({ day: run.label }).length,
      late: report?.totals.late ?? null,
    };
  });
  const approvals = runs.flatMap((run) =>
    ws.ledger.approvals({ runId: run.id }).map((a) => {
      const input = JSON.parse(a.input) as { supplier_id: string; subject: string; lines: string[] };
      return {
        id: a.id,
        day: run.label,
        supplier_id: input.supplier_id,
        supplier: ws.data.supplier(input.supplier_id).name,
        subject: input.subject,
        lines: input.lines.length,
        status: a.status,
        edited: a.final_input !== null,
        decided_by: a.decided_by,
      };
    }),
  );
  return { agent: "late-orders", ...meta, generated_at: new Date().toISOString(), days, approvals };
}

export function consoleDay(ws: Workspace, day: string) {
  const run = ws.ledger.runs({ agent: "late-orders", label: day }).at(-1);
  if (!run) return null;
  return {
    run,
    steps: ws.ledger.steps(run.id).map((s) => ({ ...s, input: parse(s.input), output: parse(s.output) })),
    approvals: ws.ledger.approvals({ runId: run.id }).map((a) => ({
      ...a,
      input: parse(a.input),
      preview: parse(a.preview),
      final_input: parse(a.final_input),
      result: parse(a.result),
      supplier: ws.data.supplier((JSON.parse(a.input) as { supplier_id: string }).supplier_id).name,
    })),
    report: ws.store.report(day),
  };
}

export function exportForConsole(
  ws: Workspace,
  out: string,
  meta: ConsoleMeta,
  evalReport: EvalReport,
): void {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, "runs"), { recursive: true });
  const manifest = consoleManifest(ws, meta);
  for (const d of manifest.days)
    writeFileSync(join(out, "runs", `${d.day}.json`), JSON.stringify(consoleDay(ws, d.day)));
  writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(out, "eval.json"), JSON.stringify(evalReport));
}
