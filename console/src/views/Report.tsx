import { useEffect, useState } from "react";
import { loadDay } from "../data.ts";
import type { DayFile } from "../types.ts";
import { Empty, longDay, Stat } from "../ui.tsx";

export function Report({ day }: { day: string }) {
  const [file, setFile] = useState<DayFile | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    loadDay(day).then(setFile, (e: Error) => setError(e.message));
  }, [day]);

  if (error) return <Empty>{error}</Empty>;
  if (!file) return <div aria-busy="true" />;
  const r = file.report;
  if (!r) return <Empty>The agent did not publish a report on {longDay(day)}.</Empty>;
  const t = r.totals;

  return (
    <article className="report">
      <header>
        <p className="label">Morning report · published by the agent at the end of its run</p>
        <h1>Late lines, {longDay(day)}</h1>
      </header>

      <div className="stats wide">
        <Stat label="Late lines" value={t.late} />
        <Stat label="Firm date" value={t.firm} />
        <Stat label="Window" value={t.window} />
        <Stat label="Shipped" value={t.shipped} />
        <Stat label="Delayed, no date" value={t.delayed} />
        <Stat label="No reply yet" value={t.no_reply} />
        <Stat label="With a person" value={t.with_a_person} />
      </div>

      <section className="summary">
        <p className="label">Summary, written by the agent</p>
        <p>{r.summary}</p>
        <p className="muted small">
          Every number and table on this page comes from the records, not from the summary.
        </p>
      </section>

      {r.needs_person.length > 0 && (
        <section>
          <h2>Needs a person</h2>
          <ul className="flags">
            {r.needs_person.map((n, i) => (
              <li key={i}>
                <span className="mono">{n.line ?? "message"}</span>
                <span className="muted">
                  {n.supplier}
                  {n.day !== day ? `, since ${n.day}` : ""}
                </span>
                <p>{n.why}</p>
              </li>
            ))}
          </ul>
        </section>
      )}

      {r.updates.length > 0 && (
        <section>
          <h2>New from suppliers</h2>
          <ul className="updates">
            {r.updates.map((u, i) => (
              <li key={i}>
                <span className="mono">{u.line}</span>
                <span>
                  <strong>{u.status}</strong> <span className="muted">{u.supplier}</span>
                </span>
                <blockquote>{u.quote}</blockquote>
              </li>
            ))}
          </ul>
        </section>
      )}

      {(r.not_opened?.length ?? 0) > 0 && (
        <section>
          <h2>Received but not opened</h2>
          <ul className="plain">
            {r.not_opened!.map((m) => (
              <li key={m.message_id}>
                <span className="muted">{m.label}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {r.drafts.length > 0 && (
        <section>
          <h2>Follow-ups waiting for approval</h2>
          <ul className="plain">
            {r.drafts.map((d, i) => (
              <li key={i}>
                <strong>{d.supplier}</strong> <span className="mono muted">{d.lines.join(", ")}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section>
        <h2>All late lines</h2>
        <div className="scroll">
          <table className="lines">
            <thead>
              <tr>
                <th>Line</th>
                <th>Supplier</th>
                <th>Item</th>
                <th>Customer</th>
                <th>Promised</th>
                <th className="num">Days late</th>
                <th>Status</th>
                <th>Last chased</th>
              </tr>
            </thead>
            <tbody>
              {r.lines.map((l) => (
                <tr key={l.line}>
                  <td className="mono">{l.line}</td>
                  <td>{l.supplier}</td>
                  <td>
                    <span className="mono">{l.sku}</span> <span className="muted">{l.qty}</span>
                  </td>
                  <td>{l.customer}</td>
                  <td className="mono">{l.promised}</td>
                  <td className="num mono">{l.days_late}</td>
                  <td
                    className={
                      l.status === "flagged for a person"
                        ? "warn"
                        : l.status === "no reply yet"
                          ? "muted"
                          : undefined
                    }
                  >
                    {l.status}
                  </td>
                  <td className="mono muted">{l.last_chased ?? "-"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </article>
  );
}
