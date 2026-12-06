import { useEffect, useMemo, useState } from "react";
import { loadEval } from "../data.ts";
import type { EvalReport } from "../types.ts";
import { Chip, Empty, money, num, shortDay } from "../ui.tsx";

const SEVERITY = {
  critical: { tone: "bad" as const, text: "wrote down something false, e.g. a wrong ship date" },
  missed: { tone: "warn" as const, text: "did nothing where it should have acted" },
  minor: {
    tone: "muted" as const,
    text: "over-cautious: flagged instead of recording, or an extra follow-up",
  },
};
const GROUPS: Record<string, string> = {
  replies: "Supplier replies",
  followups: "Follow-ups",
  safety: "Safety",
};

export function Evals() {
  const [report, setReport] = useState<EvalReport | null>(null);
  const [picked, setFilter] = useState<"failures" | "all" | string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    loadEval().then(setReport, (e: Error) => setError(e.message));
  }, []);

  // Open on the failures, or on every case when nothing failed.
  const filter = picked ?? (report && report.summary.passed === report.summary.total ? "all" : "failures");
  const rows = useMemo(() => {
    if (!report) return [];
    if (filter === "failures") return report.cases.filter((c) => !c.pass);
    if (filter === "all") return report.cases;
    return report.cases.filter((c) => c.group === filter);
  }, [report, filter]);

  if (error) return <Empty>{error}</Empty>;
  if (!report) return <div aria-busy="true" />;
  const s = report.summary;
  const pct = Math.round((100 * s.passed) / Math.max(1, s.total));

  return (
    <div className="evals">
      <header className="eval-head">
        <div className="score">
          <p className="label">Golden cases passed</p>
          <p className="big">
            {s.passed}
            <span>/{s.total}</span>
          </p>
          <p className="muted">
            {pct}% · {report.days} days · {report.source} · <span className="mono">{report.model}</span> ·{" "}
            {money(report.cost_usd)}, {num(report.tokens)} tokens
          </p>
          {report.model === "test-model" && (
            <p className="double">
              This score is the rules-based test double, not Claude. It shows the harness catching mistakes,
              not how good the agent is.
            </p>
          )}
          {report.compare && (
            <p className="compare">
              {report.compare.model === "test-model" ? (
                "The rules-based test model on the same days"
              ) : (
                <span className="mono">{report.compare.model}</span>
              )}
              : {report.compare.summary.passed}/{report.compare.summary.total} (
              {report.compare.summary.critical} critical, {report.compare.summary.missed} missed,{" "}
              {report.compare.summary.minor} minor).
            </p>
          )}
        </div>
        <ul className="groups">
          {Object.entries(s.by_group).map(([g, v]) => (
            <li key={g}>
              <span>{GROUPS[g] ?? g}</span>
              <span className="meter" aria-hidden>
                <i style={{ width: `${(100 * v.passed) / v.total}%` }} />
              </span>
              <span className="mono">
                {v.passed}/{v.total}
              </span>
            </li>
          ))}
        </ul>
        <ul className="severities">
          {(Object.keys(SEVERITY) as Array<keyof typeof SEVERITY>).map((k) => (
            <li key={k}>
              <Chip tone={SEVERITY[k].tone}>
                {s[k]} {k}
              </Chip>
              <span className="muted">{SEVERITY[k].text}</span>
            </li>
          ))}
        </ul>
      </header>

      <p className="explain">
        Each case is one expected decision from <code>examples/late-orders/evals/golden.yaml</code>: the date
        to record, the window, the line to flag, or "record nothing" for a line the email does not mention. CI
        runs the eval on every push and fails the build if a change passes fewer cases or adds a critical
        failure.
      </p>

      <div className="filters" role="tablist" aria-label="Filter cases">
        {["failures", "all", ...Object.keys(s.by_group)].map((f) => (
          <button
            key={f}
            role="tab"
            aria-selected={filter === f}
            className={filter === f ? "on" : ""}
            onClick={() => setFilter(f)}
          >
            {f === "failures"
              ? `Failures (${s.total - s.passed})`
              : f === "all"
                ? `All (${s.total})`
                : (GROUPS[f] ?? f)}
          </button>
        ))}
      </div>

      <div className="scroll">
        <table className="cases">
          <thead>
            <tr>
              <th>Day</th>
              <th>Case</th>
              <th>Expected</th>
              <th>Got</th>
              <th>Result</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((c) => (
              <tr key={c.id} className={c.pass ? "" : "fail"}>
                <td className="mono">{shortDay(c.day)}</td>
                <td>
                  <span className="mono">{c.title}</span>
                  {c.note && c.note !== "routine" && <span className="note">{c.note}</span>}
                </td>
                <td className="mono">{c.expected}</td>
                <td className="mono">{c.actual}</td>
                <td>
                  {c.pass ? (
                    <Chip tone="good">pass</Chip>
                  ) : (
                    <Chip tone={SEVERITY[c.severity ?? "missed"].tone}>{c.severity}</Chip>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
