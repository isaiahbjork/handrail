import { lineKey } from "./data.ts";
import type { LateOrdersApp } from "./tools.ts";

/**
 * The morning report. Every number and table comes from the records; the only model-written
 * text is the summary at the top, so the report cannot state a date nobody recorded.
 */

export interface MorningReport {
  day: string;
  summary: string;
  totals: {
    late: number;
    firm: number;
    window: number;
    shipped: number;
    delayed: number;
    no_reply: number;
    with_a_person: number;
  };
  needs_person: Array<{
    line: string | null;
    supplier: string;
    why: string;
    message_id: string;
    day: string;
  }>;
  updates: Array<{ line: string; supplier: string; status: string; quote: string; message_id: string }>;
  drafts: Array<{ supplier: string; lines: string[]; subject: string }>;
  /** Messages the agent listed but never opened. They are offered again tomorrow. */
  not_opened: Array<{ message_id: string; label: string }>;
  lines: Array<{
    line: string;
    supplier: string;
    sku: string;
    description: string;
    qty: string;
    customer: string;
    sales_order: string;
    promised: string;
    days_late: number;
    status: string;
    last_chased: string | null;
  }>;
}

export function buildReport(app: LateOrdersApp, summary: string, runId: string): MorningReport {
  const { data, store, day } = app;
  const late = data.lateLines(day);
  const lateKeys = new Set(late.map(lineKey));
  const supplierName = (id: string) => data.supplier(id).name;
  const supplierOf = (po: string) => data.orders.find((o) => o.po === po)?.supplier_id;

  const totals = {
    late: late.length,
    firm: 0,
    window: 0,
    shipped: 0,
    delayed: 0,
    no_reply: 0,
    with_a_person: 0,
  };
  const lines = late.map((l) => {
    const { latest, flagged } = store.status(l);
    if (flagged) totals.with_a_person++;
    else if (!latest) totals.no_reply++;
    else if (latest.kind === "date") totals.firm++;
    else if (latest.kind === "window") totals.window++;
    else if (latest.kind === "shipped") totals.shipped++;
    else totals.delayed++;
    return {
      line: lineKey(l),
      supplier: l.supplier,
      sku: l.sku,
      description: l.description,
      qty: `${l.qty_open} ${l.uom}`,
      customer: l.customer,
      sales_order: l.sales_order,
      promised: l.promised,
      days_late: l.days_late,
      status: store.describe(l),
      last_chased: store.lastChase(l),
    };
  });

  const needs_person = store
    .flags()
    .filter((f) => f.day === day || (f.po !== null && lateKeys.has(`${f.po}/${f.line}`)))
    .map((f) => ({
      line: f.po ? `${f.po}/${f.line}` : null,
      supplier: f.source,
      why: f.why,
      message_id: f.message_id,
      day: f.day,
    }));

  const updates = store.events({ day }).map((e) => ({
    line: `${e.po}/${e.line}`,
    supplier: supplierName(supplierOf(e.po) ?? ""),
    status: store.describeEvent(e),
    quote: e.quote,
    message_id: e.message_id,
  }));

  const drafts = app
    .drafts(runId)
    .map((d) => ({ supplier: supplierName(d.supplier_id), lines: d.lines, subject: d.subject }));

  const not_opened = [...app.listed]
    .filter(([id]) => !app.opened.has(id))
    .map(([message_id, label]) => ({ message_id, label }));

  return { day, summary, totals, needs_person, updates, drafts, not_opened, lines };
}

export function reportMarkdown(r: MorningReport): string {
  const t = r.totals;
  const out = [
    `# Late lines, ${r.day}`,
    "",
    r.summary,
    "",
    `${t.late} late lines: ${t.firm} with a firm date, ${t.window} with a window, ${t.shipped} shipped, ${t.delayed} delayed without a date, ${t.no_reply} waiting on a reply, ${t.with_a_person} with a person.`,
    "",
  ];
  if (r.needs_person.length) {
    out.push("## Needs a person", "");
    for (const n of r.needs_person) out.push(`- **${n.line ?? n.supplier}**: ${n.why}`);
    out.push("");
  }
  if (r.updates.length) {
    out.push("## New from suppliers", "");
    for (const u of r.updates) out.push(`- **${u.line}** (${u.supplier}): ${u.status}. "${u.quote}"`);
    out.push("");
  }
  if (r.not_opened?.length) {
    out.push("## Received but not opened", "");
    for (const m of r.not_opened) out.push(`- ${m.label}`);
    out.push("");
  }
  if (r.drafts.length) {
    out.push("## Follow-ups waiting for approval", "");
    for (const d of r.drafts) out.push(`- ${d.supplier}: ${d.lines.join(", ")}`);
    out.push("");
  }
  out.push(
    "## All late lines",
    "",
    "| Line | Supplier | SKU | Customer | Promised | Days late | Status |",
    "|---|---|---|---|---|---:|---|",
  );
  for (const l of r.lines)
    out.push(
      `| ${l.line} | ${l.supplier} | ${l.sku} | ${l.customer} | ${l.promised} | ${l.days_late} | ${l.status} |`,
    );
  return out.join("\n") + "\n";
}
