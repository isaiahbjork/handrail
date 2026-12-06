import { useEffect, useState } from "react";
import { loadDay } from "../data.ts";
import type { DayFile, Step } from "../types.ts";
import { Chip, Empty, Json, longDay, money, num, Stat } from "../ui.tsx";

const POLICY: Record<string, string> = { auto: "auto", needs_approval: "needs approval", blocked: "blocked" };

function tone(s: Step): "good" | "bad" | "warn" | "accent" | "muted" | "plain" {
  if (s.kind === "decision") return s.status === "rejected" ? "bad" : "good";
  if (["error", "invalid", "blocked", "refused"].includes(s.status)) return "bad";
  if (s.status === "queued") return "accent";
  return "muted";
}

function title(s: Step): string {
  if (s.kind === "model") return s.parent_seq ? `${s.model} reads the email` : `${s.model}`;
  if (s.kind === "decision") return `${s.status.replace(/_/g, " ")}: ${s.name}`;
  return s.name ?? s.kind;
}

/** One line under the title, so the timeline reads without opening every step. */
function gist(s: Step): string | null {
  const out = s.output as Record<string, unknown> | null;
  const input = s.input as Record<string, unknown> | null;
  if (s.kind === "model" && !s.parent_seq) {
    const o = out as { text?: string; tool_calls?: string[] } | null;
    return o?.tool_calls?.length ? `calls ${o.tool_calls.join(", ")}` : (o?.text ?? null);
  }
  if (s.kind === "decision")
    return `by ${String((input as { by?: string })?.by ?? "")}${s.reason ? `: ${s.reason}` : ""}`;
  if (out && "error" in out) return String(out.error);
  if (s.name === "record_line_update" && out) return `${String(out.recorded)}: ${String(out.status)}`;
  if (s.name === "flag_for_review" && input) return String(input.why);
  if (s.name === "draft_followup" && input) return `to ${String(input.to)}: ${String(input.subject)}`;
  if (s.name === "read_reply" && out) {
    const m = (out as { message?: { from?: string; subject?: string } }).message;
    return m ? `${m.from}: ${m.subject}` : null;
  }
  if (s.name === "list_new_replies" && Array.isArray(out))
    return `${out.length} new ${out.length === 1 ? "message" : "messages"}`;
  if (s.name === "get_followup_candidates" && Array.isArray(out))
    return `${out.length} ${out.length === 1 ? "supplier" : "suppliers"} to follow up`;
  return null;
}

export function Timeline({ day }: { day: string }) {
  const [file, setFile] = useState<DayFile | null>(null);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    loadDay(day).then(setFile, (e: Error) => setError(e.message));
  }, [day]);

  if (error) return <Empty>{error}</Empty>;
  if (!file) return <div aria-busy="true" />;
  const { run, steps } = file;
  const wall = run.ended_at ? Math.max(0, Date.parse(run.ended_at) - Date.parse(run.started_at)) : null;
  // A replay takes milliseconds; the time the model took is the recorded latency of its calls.
  const replay = run.mode === "replay";
  const modelMs = steps.reduce((sum, s) => sum + (s.kind === "model" ? (s.latency_ms ?? 0) : 0), 0);
  const ms = (v: number | null) => (v === null ? "-" : v < 1000 ? `${v} ms` : `${(v / 1000).toFixed(1)} s`);
  // The test model uses no tokens; showing "0 tok $0" on every row would be noise.
  const metered = run.model !== "test-model";
  const toggle = (seq: number) =>
    setOpen((o) => (o.has(seq) ? (o.delete(seq), new Set(o)) : new Set(o.add(seq))));

  return (
    <div className="timeline">
      <header className="run-head">
        <div>
          <p className="label">
            Run <span className="id">{run.id}</span> · {run.mode} mode
          </p>
          <h1>{longDay(day)}</h1>
        </div>
        <div className="stats">
          <Stat
            label="Status"
            value={<Chip tone={run.status === "completed" ? "good" : "bad"}>{run.status}</Chip>}
            sub={run.stop_reason ?? undefined}
          />
          <Stat label="Model" value={<span className="mono">{run.model}</span>} />
          <Stat label="Turns" value={run.turns} sub={`${run.tool_calls} tool calls`} />
          <Stat
            label="Tokens"
            value={num(run.input_tokens + run.output_tokens + run.cache_read_tokens + run.cache_write_tokens)}
            sub={run.cache_read_tokens ? `${num(run.cache_read_tokens)} from cache` : undefined}
          />
          <Stat label="Cost" value={money(run.cost_usd)} sub="cap $0.75" />
          {replay ? (
            <Stat label="Model time" value={ms(modelMs)} sub={`recorded; replayed in ${ms(wall)}`} />
          ) : (
            <Stat label="Wall time" value={ms(wall)} />
          )}
        </div>
      </header>

      <ol className="steps">
        {steps.map((s) => {
          const g = gist(s);
          const nested = s.parent_seq !== null && s.kind === "model";
          return (
            <li key={s.seq} className={`step ${s.kind} ${nested ? "nested" : ""}`}>
              <button className="step-row" onClick={() => toggle(s.seq)} aria-expanded={open.has(s.seq)}>
                <span className="seq mono">{s.seq}</span>
                <span className={`glyph ${s.kind}`} aria-hidden />
                <span className="main">
                  <span className="name">
                    <strong className={s.kind === "tool" ? "mono" : undefined}>{title(s)}</strong>
                    {s.policy && (
                      <Chip tone={s.policy === "auto" ? "muted" : s.policy === "blocked" ? "bad" : "accent"}>
                        {POLICY[s.policy] ?? s.policy}
                      </Chip>
                    )}
                    {s.kind !== "model" && s.status !== "ok" && (
                      <Chip tone={tone(s)}>{s.status.replace(/_/g, " ")}</Chip>
                    )}
                  </span>
                  {s.reason && s.kind === "tool" && <span className="reason">{s.reason}</span>}
                  {g && <span className="gist">{g}</span>}
                </span>
                <span className="nums mono">
                  {s.latency_ms !== null && (
                    <span>
                      {s.latency_ms < 1000 ? `${s.latency_ms} ms` : `${(s.latency_ms / 1000).toFixed(1)} s`}
                    </span>
                  )}
                  {s.kind === "model" && metered && (
                    <span>
                      {num(
                        (s.input_tokens ?? 0) +
                          (s.output_tokens ?? 0) +
                          (s.cache_read_tokens ?? 0) +
                          (s.cache_write_tokens ?? 0),
                      )}{" "}
                      tok
                    </span>
                  )}
                  {s.kind === "model" && metered && <span>{money(s.cost_usd)}</span>}
                </span>
              </button>
              {open.has(s.seq) && (
                <div className="step-body">
                  {s.input !== null && (
                    <div>
                      <p className="label">Input</p>
                      <Json value={s.input} />
                    </div>
                  )}
                  <div>
                    <p className="label">Output</p>
                    <Json value={s.output} />
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ol>
      {run.summary && (
        <p className="final">
          <span className="label">Agent's last message</span>
          {run.summary}
        </p>
      )}
    </div>
  );
}
