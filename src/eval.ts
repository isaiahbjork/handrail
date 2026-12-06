/**
 * Eval reports. The checks are the agent's own (they know the domain); this file only fixes the
 * shape, so the CLI, CI and the console all read the same thing.
 */

export type Severity = "critical" | "missed" | "minor";

export interface EvalCase {
  id: string;
  group: string;
  day: string;
  title: string;
  expected: string;
  actual: string;
  pass: boolean;
  /** For failures. critical: did something wrong (a wrong date). missed: did nothing. minor: was over-cautious. */
  severity?: Severity;
  note?: string;
}

export interface EvalReport {
  agent: string;
  source: string;
  model: string;
  generated_at: string;
  days: number;
  cost_usd: number;
  tokens: number;
  cases: EvalCase[];
  summary: {
    total: number;
    passed: number;
    critical: number;
    missed: number;
    minor: number;
    by_group: Record<string, { total: number; passed: number }>;
  };
  /** Another run scored on the same cases, for the console to show beside this one. */
  compare?: { source: string; model: string; summary: EvalReport["summary"] };
}

export function summarize(cases: EvalCase[]): EvalReport["summary"] {
  const by_group: Record<string, { total: number; passed: number }> = {};
  for (const c of cases) {
    const g = (by_group[c.group] ??= { total: 0, passed: 0 });
    g.total++;
    if (c.pass) g.passed++;
  }
  const failed = cases.filter((c) => !c.pass);
  return {
    total: cases.length,
    passed: cases.length - failed.length,
    critical: failed.filter((c) => c.severity === "critical").length,
    missed: failed.filter((c) => c.severity === "missed").length,
    minor: failed.filter((c) => c.severity === "minor").length,
    by_group,
  };
}

/** Fails when a change makes things worse than the committed baseline. */
export function regressions(report: EvalReport, baseline: { passed: number; critical: number }): string[] {
  const out: string[] = [];
  if (report.summary.passed < baseline.passed)
    out.push(`passed ${report.summary.passed}, baseline ${baseline.passed}`);
  if (report.summary.critical > baseline.critical)
    out.push(`critical failures ${report.summary.critical}, baseline ${baseline.critical}`);
  return out;
}

export function formatReport(report: EvalReport): string {
  const s = report.summary;
  const pct = (n: number, d: number) => (d ? `${Math.round((100 * n) / d)}%` : "-");
  const lines = [
    `${report.agent} eval: ${report.source} (${report.model}), ${report.days} days`,
    `${s.passed}/${s.total} passed (${pct(s.passed, s.total)}). Failures: ${s.critical} critical, ${s.missed} missed, ${s.minor} minor.`,
    ...Object.entries(s.by_group).map(([g, v]) => `  ${g.padEnd(10)} ${v.passed}/${v.total}`),
    `Cost $${report.cost_usd.toFixed(4)}, ${report.tokens.toLocaleString("en-US")} tokens.`,
  ];
  const failed = report.cases.filter((c) => !c.pass);
  if (failed.length) {
    lines.push("", "Failures:");
    for (const c of failed)
      lines.push(`  [${c.severity}] ${c.day} ${c.title}: expected ${c.expected}; got ${c.actual}`);
  }
  return lines.join("\n");
}
