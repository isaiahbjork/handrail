import { useEffect, useMemo, useState } from "react";
import { approverName, loadDay, sendDecision, setApproverName } from "../data.ts";
import type { Approval, ApprovalSummary, DayFile, Manifest, ReportLine } from "../types.ts";
import { Chip, Empty, longDay, shortDay } from "../ui.tsx";

export type LocalDecision = { status: "approved" | "rejected"; by: string; body?: string; note?: string };

const statusOf = (a: Pick<ApprovalSummary, "status" | "edited">) =>
  a.status === "deciding" ? (
    <Chip tone="warn">Sending</Chip>
  ) : a.status === "pending" ? (
    <Chip tone="accent">Waiting</Chip>
  ) : a.status === "rejected" ? (
    <Chip tone="bad">Rejected</Chip>
  ) : a.edited ? (
    <Chip tone="good">Approved, edited</Chip>
  ) : (
    <Chip tone="good">Approved</Chip>
  );

export function Approvals({
  manifest,
  day,
  live,
  token,
  onChanged,
  onOpenDay,
  local,
  onLocal,
}: {
  manifest: Manifest;
  day: string;
  live: boolean;
  token: string | null;
  onChanged(): void;
  onOpenDay(day: string): void;
  /** Decisions made in this tab on the static copy. App keeps them, so they survive switching views. */
  local: Record<string, LocalDecision>;
  onLocal(id: string, decision: LocalDecision): void;
}) {
  const items = useMemo(
    () =>
      manifest.approvals.map((a) => {
        const l = local[a.id];
        return l ? { ...a, status: l.status, edited: !!l.body } : a;
      }),
    [manifest, local],
  );
  const waiting = items.filter((a) => a.status === "pending");
  const today = items.filter((a) => a.day === day && a.status !== "pending");
  const [selected, setSelected] = useState<string | null>(null);
  const chosen = items.find((a) => a.id === selected && (a.day === day || a.status === "pending"));
  const current = chosen ?? waiting.find((a) => a.day === day) ?? today[0] ?? waiting[0];

  return (
    <div className="approvals">
      <aside className="queue" aria-label="Follow-up drafts">
        <h2 className="label">Waiting for a person · {waiting.length}</h2>
        {waiting.length === 0 && <Empty>Nothing is waiting.</Empty>}
        <ul>
          {waiting.map((a) => (
            <Item
              key={a.id}
              a={a}
              on={current?.id === a.id}
              onClick={() => (a.day === day ? setSelected(a.id) : (onOpenDay(a.day), setSelected(a.id)))}
            />
          ))}
        </ul>
        <h2 className="label">
          Decided on {shortDay(day)} · {today.length}
        </h2>
        {today.length === 0 && <Empty>No drafts were decided this day.</Empty>}
        <ul>
          {today.map((a) => (
            <Item key={a.id} a={a} on={current?.id === a.id} onClick={() => setSelected(a.id)} />
          ))}
        </ul>
      </aside>
      {current ? (
        <Detail
          key={current.id}
          summary={current}
          live={live}
          local={local[current.id]}
          onDecide={async (d) => {
            setSelected(current.id); // stay on the decided draft so the result is visible
            if (live && token) {
              await sendDecision(
                current.id,
                {
                  action: d.status === "approved" ? "approve" : "reject",
                  by: d.by,
                  body: d.body,
                  note: d.note,
                },
                token,
              );
              onChanged();
            } else {
              onLocal(current.id, d);
            }
          }}
        />
      ) : (
        <section className="detail">
          <Empty>No follow-ups were drafted on {longDay(day)}.</Empty>
        </section>
      )}
    </div>
  );
}

function Item({ a, on, onClick }: { a: ApprovalSummary; on: boolean; onClick(): void }) {
  return (
    <li>
      <button className={`item ${on ? "on" : ""}`} onClick={onClick} aria-pressed={on}>
        <span className="row">
          <strong>{a.supplier}</strong>
          {statusOf(a)}
        </span>
        <span className="subject">{a.subject}</span>
        <span className="meta">
          {shortDay(a.day)} · {a.lines} {a.lines === 1 ? "line" : "lines"}
        </span>
      </button>
    </li>
  );
}

function Detail({
  summary,
  live,
  local,
  onDecide,
}: {
  summary: ApprovalSummary;
  live: boolean;
  local?: LocalDecision;
  onDecide(d: LocalDecision): Promise<void>;
}) {
  const [file, setFile] = useState<DayFile | null>(null);
  const [mode, setMode] = useState<"view" | "edit" | "reject">("view");
  const [body, setBody] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [by, setBy] = useState(approverName);
  const signer = live ? by.trim() : "you (this tab)";

  useEffect(() => {
    loadDay(summary.day).then(setFile, (e: Error) => setError(e.message));
  }, [summary.day, summary.status]);

  const a: Approval | undefined = file?.approvals.find((x) => x.id === summary.id);
  if (error)
    return (
      <section className="detail">
        <Empty>{error}</Empty>
      </section>
    );
  if (!file || !a) return <section className="detail" aria-busy="true" />;

  const draft = a.input;
  const sentBody = local?.body ?? a.final_input?.body ?? draft.body;
  const pending = summary.status === "pending" && !local;
  const lines = draft.lines
    .map((k) => file.report?.lines.find((l) => l.line === k))
    .filter((l): l is ReportLine => !!l);

  const act = async (d: Omit<LocalDecision, "by">) => {
    if (!signer) return setError("Add your name first; it is written on the decision.");
    setBusy(true);
    setError(null);
    try {
      await onDecide({ ...d, by: signer });
      setMode("view");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="detail" aria-label={`Draft to ${a.supplier}`}>
      <header className="detail-head">
        <div>
          <p className="label">Follow-up draft · queued {longDay(summary.day)}</p>
          <h1>{a.supplier}</h1>
        </div>
        {statusOf(summary)}
      </header>

      {a.reason && (
        <p className="why">
          <span className="label">Why the agent drafted it</span>
          {a.reason}
        </p>
      )}

      <article className="email">
        <dl>
          <dt>To</dt>
          <dd>{draft.to}</dd>
          <dt>Subject</dt>
          <dd>{draft.subject}</dd>
        </dl>
        {mode === "edit" ? (
          <textarea
            value={body}
            onChange={(e) => setBody(e.target.value)}
            rows={Math.max(10, body.split("\n").length + 2)}
            aria-label="Email body"
            autoFocus
          />
        ) : sentBody !== draft.body ? (
          <Diff before={draft.body} after={sentBody} />
        ) : (
          <pre className="body">{draft.body}</pre>
        )}
      </article>

      {lines.length > 0 && (
        <div className="scroll">
          <table className="lines">
            <caption className="label">Lines in this email, as of that morning</caption>
            <thead>
              <tr>
                <th>Line</th>
                <th>Item</th>
                <th>Customer</th>
                <th>Promised</th>
                <th className="num">Days late</th>
                <th>What we know</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l) => (
                <tr key={l.line}>
                  <td className="mono">{l.line}</td>
                  <td>
                    <span className="mono">{l.sku}</span> <span className="muted">{l.qty}</span>
                  </td>
                  <td>{l.customer}</td>
                  <td className="mono">{l.promised}</td>
                  <td className="num mono">{l.days_late}</td>
                  <td>{l.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {pending ? (
        <div className="actions">
          {live && (
            <label className="signer">
              <span className="label">Deciding as</span>
              <input
                value={by}
                onChange={(e) => (setBy(e.target.value), setApproverName(e.target.value))}
                placeholder="Your name"
                aria-label="Your name"
              />
            </label>
          )}
          {mode === "view" && (
            <>
              <button
                className="primary"
                disabled={busy || !signer}
                onClick={() => act({ status: "approved" })}
              >
                Approve and send
              </button>
              <button disabled={busy} onClick={() => (setBody(draft.body), setMode("edit"))}>
                Edit
              </button>
              <button className="danger" disabled={busy} onClick={() => setMode("reject")}>
                Reject
              </button>
            </>
          )}
          {mode === "edit" && (
            <>
              <button
                className="primary"
                disabled={busy || body.trim().length < 20}
                onClick={() => act({ status: "approved", body })}
              >
                Approve with edits
              </button>
              <button disabled={busy} onClick={() => setMode("view")}>
                Cancel
              </button>
            </>
          )}
          {mode === "reject" && (
            <form
              className="reject"
              onSubmit={(e) => (e.preventDefault(), act({ status: "rejected", note }))}
            >
              <input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Why not? Saved to the ledger."
                aria-label="Reason for rejecting"
                autoFocus
              />
              <button className="danger" disabled={busy || note.trim().length < 3}>
                Reject
              </button>
              <button type="button" disabled={busy} onClick={() => setMode("view")}>
                Cancel
              </button>
            </form>
          )}
          {!live && (
            <p className="hint">
              This is a static copy: decisions here stay in this tab. Run it locally with{" "}
              <code>late-orders serve</code> to send them.
            </p>
          )}
          {error && <p className="error">{error}</p>}
        </div>
      ) : (
        <p className="decided">
          {local
            ? local.status === "rejected"
              ? `Rejected in this tab: ${local.note}`
              : "Approved in this tab. In a live workspace this sends the email and logs the follow-up."
            : a.status === "deciding"
              ? `Being sent now. If it stays like this, the process stopped mid-send: check the outbox, then run late-orders release ${a.id}.`
              : a.status === "rejected"
                ? `Rejected by ${a.decided_by}: ${a.note ?? "no reason given"}`
                : `Approved by ${a.decided_by}${a.final_input ? " with edits" : ""}. Sent as ${a.result?.message_id ?? "-"}.`}
        </p>
      )}
    </section>
  );
}

/** Line diff between the draft and what was sent. Approvers usually add a sentence, so a simple LCS is plenty. */
function Diff({ before, after }: { before: string; after: string }) {
  const a = before.split("\n");
  const b = after.split("\n");
  const dp = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const out: Array<{ t: " " | "+" | "-"; s: string }> = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) (out.push({ t: " ", s: a[i++]! }), j++);
    else if (j < b.length && (i >= a.length || dp[i]![j + 1]! >= dp[i + 1]![j]!))
      out.push({ t: "+", s: b[j++]! });
    else out.push({ t: "-", s: a[i++]! });
  }
  return (
    <pre className="body diff" aria-label="Changes the approver made">
      {out.map((l, k) => (
        <span key={k} className={l.t === "+" ? "add" : l.t === "-" ? "del" : undefined}>
          {l.s || " "}
          {"\n"}
        </span>
      ))}
    </pre>
  );
}
