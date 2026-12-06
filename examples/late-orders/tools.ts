import { z } from "zod";
import { defineTool, ToolError, type ToolContext } from "../../src/tool.ts";
import { lineKey, zonedInstant, type LateLine, type SampleData, type Supplier } from "./data.ts";
import type { InboundMessage, Mailbox, Transport } from "./mail.ts";
import { checkReading, dateProblems, quoteFound, readReply } from "./reader.ts";
import { buildReport } from "./report.ts";
import type { Store } from "./store.ts";

/** Everything the tools can touch for one business day. */
export interface LateOrdersApp {
  day: string;
  data: SampleData;
  store: Store;
  mailbox: Mailbox;
  outbox: Transport;
  readerModel: string;
  /** Our From address on follow-ups. */
  from: string;
  /** The distributor's time zone; the morning run sees mail that arrived before 07:00 there. */
  timeZone: string;
  /** Messages handed to the agent in this run (id -> "from: subject"). */
  listed: Map<string, string>;
  /** Messages the agent opened with read_reply; only these are marked processed when the run completes. */
  opened: Set<string>;
  /** Follow-ups queued for approval in a run, for the report. */
  drafts: (runId: string) => Array<{ supplier_id: string; lines: string[]; subject: string }>;
  /** Lines in follow-ups that are still waiting for a person. They are not drafted again. */
  waiting: () => Set<string>;
  /** The clock for sending: real time in live use, a fixed morning in test, record and replay runs. */
  now: () => Date;
}

type Ctx = ToolContext<LateOrdersApp>;
const LineRef = z.string().regex(/^PO-\d+\/\d+$/, "use PO-12345/2 (PO number, slash, line number)");

// ---------------------------------------------------------------- helpers
async function inbox(app: LateOrdersApp): Promise<InboundMessage[]> {
  const cutoff = zonedInstant(app.day, "07:00", app.timeZone);
  const done = app.store.processed();
  return (await app.mailbox.list(cutoff)).filter((m) => !done.has(m.id));
}

async function message(app: LateOrdersApp, id: string): Promise<InboundMessage> {
  if (!app.listed.has(id))
    throw new ToolError(`Message ${id} was not returned by list_new_replies in this run.`);
  const found = (await inbox(app)).find((m) => m.id === id);
  if (!found) throw new ToolError(`Message ${id} is not in the inbox.`);
  return found;
}

/**
 * The supplier a message comes from: the exact domain of the From address (never the display
 * name). Mail your server could not tie to that domain (no DMARC pass, no aligned DKIM) is never
 * treated as coming from a supplier.
 */
function senderOf(app: LateOrdersApp, m: InboundMessage): Supplier | null {
  return m.authenticated === false ? null : app.data.supplierFor(m.address);
}

/** The sender's local calendar date: what "Thursday" and "next week" are relative to. */
function senderDay(m: InboundMessage, supplier: Supplier | null, fallbackZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: supplier?.timezone ?? fallbackZone }).format(m.date);
}

function openLinesFor(app: LateOrdersApp, supplierId: string): LateLine[] {
  return app.data.lateLines(app.day).filter((l) => l.supplier_id === supplierId);
}

function lineFor(app: LateOrdersApp, m: InboundMessage, po: string, line: number): LateLine {
  const supplier = senderOf(app, m);
  if (!supplier)
    throw new ToolError(
      `${m.from} is not a supplier, so no line can be updated from this message. Flag it if a person should see it.`,
    );
  const found = openLinesFor(app, supplier.id).find((l) => l.po === po && l.line === line);
  if (!found)
    throw new ToolError(
      `${po}/${line} is not an open late line for ${supplier.name}. If the email is about another PO, flag the message instead.`,
    );
  return found;
}

function candidates(app: LateOrdersApp) {
  const bySupplier = new Map<string, LateLine[]>();
  const waiting = app.waiting();
  for (const l of app.data.lateLines(app.day)) {
    if (!waiting.has(lineKey(l)) && app.store.needsFollowUp(l, app.data.supplier(l.supplier_id), app.day)) {
      bySupplier.set(l.supplier_id, [...(bySupplier.get(l.supplier_id) ?? []), l]);
    }
  }
  return bySupplier;
}

// ---------------------------------------------------------------- tools
export const listNewReplies = defineTool<LateOrdersApp, Record<string, never>>({
  name: "list_new_replies",
  description: "List inbox messages that arrived before this morning's run and have not been processed yet.",
  input: z.object({}),
  policy: "auto",
  async run(_input, { app }: Ctx) {
    const msgs = await inbox(app);
    msgs.forEach((m) => app.listed.set(m.id, `${m.from}: ${m.subject}`));
    return msgs.map((m) => ({
      message_id: m.id,
      from: m.from,
      supplier_id: senderOf(app, m)?.id ?? null,
      subject: m.subject,
      received: m.date.toISOString(),
    }));
  },
});

export const readReplyTool = defineTool<LateOrdersApp, { message_id: string }>({
  name: "read_reply",
  description:
    "Open one message: the full text, the sender's supplier record, that supplier's open late lines, and a first reading by a smaller model with automatic checks. You decide what to record.",
  input: z.object({ message_id: z.string() }),
  policy: "auto",
  async run({ message_id }, ctx: Ctx) {
    const { app } = ctx;
    const m = await message(app, message_id);
    app.opened.add(m.id);
    const supplier = senderOf(app, m);
    const open = supplier ? openLinesFor(app, supplier.id) : [];
    const day = senderDay(m, supplier, app.timeZone);
    const reading = await readReply(
      {
        email_date: day,
        supplier: supplier
          ? { name: supplier.name, country: supplier.country, date_style: supplier.date_style }
          : null,
        open_lines: open.map(({ po, line, sku, description, qty_open }) => ({
          po,
          line,
          sku,
          description,
          qty_open,
        })),
        email: { from: m.from, subject: m.subject, body: m.text },
      },
      app.readerModel,
      ctx as ToolContext<unknown>,
    );
    return {
      message: {
        message_id: m.id,
        from: m.from,
        sent: m.date.toISOString(),
        sender_local_date: day,
        subject: m.subject,
        body: m.text,
      },
      supplier: supplier
        ? { id: supplier.id, name: supplier.name, country: supplier.country, date_style: supplier.date_style }
        : null,
      open_lines: open.map((l) => ({
        line: lineKey(l),
        sku: l.sku,
        qty_open: l.qty_open,
        promised: l.promised,
        status: app.store.describe(l),
      })),
      reading,
      checks: checkReading(reading, m, new Set(open.map(lineKey)), day),
    };
  },
});

const Update = z.object({
  line: LineRef,
  kind: z.enum(["date", "window", "shipped", "reason"]),
  ship_date: z.string().optional().describe("YYYY-MM-DD; for date and shipped"),
  window_start: z.string().optional().describe("YYYY-MM-DD; for window"),
  window_end: z.string().optional().describe("YYYY-MM-DD; for window"),
  delay_reason: z.string().optional().describe("Why it is late, in a few words, when the supplier said"),
  message_id: z.string(),
  quote: z
    .string()
    .describe("The exact sentence from the email that supports this, copied character for character"),
});

export const recordLineUpdate = defineTool<LateOrdersApp, z.infer<typeof Update>>({
  name: "record_line_update",
  description:
    "Record what a supplier said about one line: a firm ship date, a ship window, that it already shipped, or a delay reason without a date. Only what the email states; cite the sentence.",
  input: Update,
  policy: "auto",
  async run(u, { app, runId }: Ctx) {
    const m = await message(app, u.message_id);
    const [po, ln] = u.line.split("/") as [string, string];
    const line = lineFor(app, m, po, Number(ln));
    if (!quoteFound(u.quote, m.text))
      throw new ToolError(
        "The quote is not in the email. Copy the supporting sentence exactly, or flag the message.",
      );
    const problems = dateProblems(u, senderDay(m, senderOf(app, m), app.timeZone));
    if (problems.length) throw new ToolError(problems.join("; "));
    if (u.kind === "reason" && !u.delay_reason) throw new ToolError("kind=reason needs delay_reason.");
    const event = app.store.addEvent({
      run_id: runId,
      day: app.day,
      po: line.po,
      line: line.line,
      kind: u.kind,
      ship_date: u.kind === "date" || u.kind === "shipped" ? u.ship_date! : null,
      window_start: u.kind === "window" ? u.window_start! : null,
      window_end: u.kind === "window" ? u.window_end! : null,
      reason: u.delay_reason ?? null,
      note: null,
      message_id: m.id,
      quote: u.quote,
    });
    return { recorded: lineKey(line), status: app.store.describeEvent(event) };
  },
});

export const flagForReview = defineTool<LateOrdersApp, { message_id: string; line?: string; why: string }>({
  name: "flag_for_review",
  description:
    "Put a message, or one line, on the list a person reviews this morning. Use it whenever a reply is unclear, is about the wrong PO, says an item cannot be supplied, changes price or quantity, or asks for something. A flagged line is not chased again automatically.",
  input: z.object({
    message_id: z.string(),
    line: LineRef.optional().describe("Set it when the problem is about one specific open line"),
    why: z.string().min(8).describe("What the person needs to know, in one or two sentences"),
  }),
  policy: "auto",
  async run(f, { app, runId }: Ctx) {
    const m = await message(app, f.message_id);
    let po: string | null = null;
    let ln: number | null = null;
    if (f.line) {
      const [p, l] = f.line.split("/") as [string, string];
      const line = lineFor(app, m, p, Number(l));
      po = line.po;
      ln = line.line;
    }
    const source = senderOf(app, m)?.name ?? m.from;
    app.store.addFlag({ run_id: runId, day: app.day, message_id: m.id, source, po, line: ln, why: f.why });
    return { flagged: f.line ?? m.id };
  },
});

export const getFollowupCandidates = defineTool<LateOrdersApp, Record<string, never>>({
  name: "get_followup_candidates",
  description:
    "Late lines that need a follow-up today, grouped by supplier, with what is already known about each. Call it after recording today's replies, since those change the list.",
  input: z.object({}),
  policy: "auto",
  run(_input, { app }: Ctx) {
    return [...candidates(app)].map(([supplierId, lines]) => {
      const s = app.data.supplier(supplierId);
      return {
        supplier_id: s.id,
        supplier: s.name,
        to: `${s.contact} <${s.email}>`,
        country: s.country,
        lines: lines.map((l) => ({
          line: lineKey(l),
          sku: l.sku,
          description: l.description,
          qty_open: `${l.qty_open} ${l.uom}`,
          promised: l.promised,
          days_late: l.days_late,
          last_chased: app.store.lastChase(l),
          known: app.store.describe(l),
        })),
      };
    });
  },
});

const Draft = z.object({
  supplier_id: z.string(),
  to: z.string(),
  subject: z.string().min(4),
  body: z.string().min(20),
  lines: z.array(LineRef).min(1).describe("Every line this email asks about"),
});

export const draftFollowup = defineTool<LateOrdersApp, z.infer<typeof Draft>>({
  name: "draft_followup",
  description:
    "Draft one follow-up email to a supplier covering all of its lines from get_followup_candidates. It is queued for a person to approve, edit or reject; nothing is sent until then.",
  input: Draft,
  policy: "needs_approval",
  check(d, { app }) {
    const due = candidates(app).get(d.supplier_id);
    if (!due) throw new ToolError(`${d.supplier_id} has no lines that need a follow-up today.`);
    const supplier = app.data.supplier(d.supplier_id);
    const addresses = d.to.match(/[^\s<>,;"']+@[^\s<>,;"']+/g) ?? [];
    if (addresses.length !== 1 || addresses[0]!.toLowerCase() !== supplier.email.toLowerCase()) {
      throw new ToolError(`Send it to ${supplier.contact} <${supplier.email}> and nobody else.`);
    }
    const extra = d.lines.filter((k) => !due.some((l) => lineKey(l) === k));
    if (extra.length) throw new ToolError(`These lines do not need a follow-up today: ${extra.join(", ")}.`);
    const missing = due.filter((l) => !d.lines.includes(lineKey(l))).map(lineKey);
    if (missing.length)
      throw new ToolError(`The email leaves out lines that need a follow-up: ${missing.join(", ")}.`);
  },
  preview: (d) => ({ to: d.to, subject: d.subject, body: d.body, lines: d.lines }),
  editable: ["subject", "body"],
  async run(d, { app }: Ctx) {
    const date = app.now();
    const sent = await app.outbox.send({ from: app.from, to: d.to, subject: d.subject, text: d.body, date });
    // The chase counts from the day it was actually sent, in the distributor's time zone.
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: app.timeZone }).format(date);
    app.store.addChases(
      d.lines.map((k) => {
        const [po, line] = k.split("/") as [string, string];
        return { day, supplier_id: d.supplier_id, po, line: Number(line), message_id: sent.messageId };
      }),
    );
    return { sent: true, message_id: sent.messageId };
  },
});

export const publishReport = defineTool<LateOrdersApp, { summary: string }>({
  name: "publish_report",
  description:
    "Publish this morning's late-lines report. The tables are built from the records; you supply a short summary of what changed and what needs a person.",
  input: z.object({ summary: z.string().min(20).max(1200) }),
  policy: "auto",
  run({ summary }, { app, runId }: Ctx) {
    const report = buildReport(app, summary, runId);
    app.store.saveReport(app.day, runId, report);
    return {
      published: app.day,
      late_lines: report.totals.late,
      needs_a_person: report.needs_person.length,
      drafts_waiting: report.drafts.length,
    };
  },
});

export const tools = [
  listNewReplies,
  readReplyTool,
  recordLineUpdate,
  flagForReview,
  getFollowupCandidates,
  draftFollowup,
  publishReport,
];
