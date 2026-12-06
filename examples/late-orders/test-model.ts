import type Anthropic from "@anthropic-ai/sdk";
import type { Model } from "../../src/model.ts";
import type { ModelRequest } from "../../src/tape.ts";
import { reply, text, toolUse, usage } from "../../src/testing.ts";
import type { Reading, ReaderInput } from "./reader.ts";

/**
 * TEST DOUBLE. A deterministic, rules-based stand-in for Claude, so the example, the tests and
 * the eval run with no API key. It speaks the same tool protocol as the real agent but is not an
 * LLM: it reads emails with regular expressions and writes follow-ups from a template. It gets
 * the hard cases wrong in the ways you would expect, which is what the eval report is for.
 */
export const TEST_MODEL = "test-model";

export function createTestModel(): Model {
  return {
    async create(req) {
      return req.output_config?.format ? readerTurn(req) : agentTurn(req);
    },
  };
}

// ---------------------------------------------------------------- agent role
type Call = { name: string; input: Record<string, unknown> };

function agentTurn(req: ModelRequest): Anthropic.Message {
  const msgs = req.messages;
  const lastAssistant = [...msgs].reverse().find((m) => m.role === "assistant");
  const lastCalls = blocks(lastAssistant).filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
  const results = resultsOf(msgs.at(-1));
  const phase = lastCalls[0]?.name ?? "start";
  const turn = msgs.filter((m) => m.role === "assistant").length;
  const respond = (calls: Call[]) =>
    reply(
      TEST_MODEL,
      calls.map((c, i) => toolUse(`toolu_test_${turn}_${i}`, c.name, c.input)),
      "tool_use",
      usage(),
    );

  switch (phase) {
    case "start":
      return respond([
        { name: "list_new_replies", input: { reason: "Start with replies that came in overnight." } },
      ]);
    case "list_new_replies": {
      const list = (results[0] as Array<{ message_id: string }> | undefined) ?? [];
      if (list.length === 0) return respond([candidatesCall()]);
      return respond(
        list.map((m) => ({
          name: "read_reply",
          input: { reason: "Read the reply before recording anything.", message_id: m.message_id },
        })),
      );
    }
    case "read_reply": {
      const calls = results.flatMap((r) => decisions(r as ReadResult));
      return respond(calls.length ? calls : [candidatesCall()]);
    }
    case "record_line_update":
    case "flag_for_review": {
      const failed = lastCalls.flatMap((c, i) => {
        const r = results[i];
        if (c.name !== "record_line_update" || !(r instanceof Error)) return [];
        const input = c.input as { message_id: string; line: string };
        return [
          {
            name: "flag_for_review",
            input: {
              reason: "The update was rejected by a check.",
              message_id: input.message_id,
              why: `Could not record ${input.line}: ${r.message}`,
            },
          },
        ];
      });
      return respond(failed.length ? failed : [candidatesCall()]);
    }
    case "get_followup_candidates": {
      const groups = (results[0] as Candidate[] | undefined) ?? [];
      if (groups.length === 0) return respond([publishCall(msgs)]);
      return respond(groups.map(draftFor));
    }
    case "draft_followup":
      return respond([publishCall(msgs)]);
    default:
      return reply(
        TEST_MODEL,
        [text("Morning run finished: replies recorded, follow-ups queued for approval, report published.")],
        "end_turn",
        usage(),
      );
  }
}

const candidatesCall = (): Call => ({
  name: "get_followup_candidates",
  input: { reason: "Replies are recorded; see which lines still need a follow-up." },
});

function publishCall(msgs: Anthropic.MessageParam[]): Call {
  const all = msgs
    .flatMap((m) => blocks(m))
    .filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
  const count = (name: string) => all.filter((b) => b.name === name).length;
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  const summary = `Read ${n(count("read_reply"), "reply", "replies")}: ${n(count("record_line_update"), "line update", "line updates")} recorded, ${n(count("flag_for_review"), "item", "items")} flagged for review. ${n(count("draft_followup"), "follow-up is", "follow-ups are")} waiting for approval.`;
  return {
    name: "publish_report",
    input: { reason: "Everything for today is recorded and drafted.", summary },
  };
}

interface ReadResult {
  message: { message_id: string };
  supplier: { id: string } | null;
  reading: Reading;
  checks: string[];
}

function decisions(r: ReadResult | Error): Call[] {
  if (r instanceof Error) return [];
  const id = r.message.message_id;
  const calls: Call[] = [];
  const bad = (key: string) => r.checks.filter((c) => c.startsWith(key));
  for (const l of r.reading.lines) {
    const key = `${l.po}/${l.line}`;
    if (bad(key).length) {
      calls.push({
        name: "flag_for_review",
        input: { reason: "The reading failed a check.", message_id: id, why: bad(key).join("; ") },
      });
    } else if (l.kind === "cannot_supply" || l.kind === "unclear") {
      calls.push({
        name: "flag_for_review",
        input: {
          reason: "Needs a person.",
          message_id: id,
          line: key,
          why: `${l.kind === "cannot_supply" ? "Supplier cannot supply this line" : "Unclear reply"}: "${l.quote}"`,
        },
      });
    } else {
      calls.push({
        name: "record_line_update",
        input: {
          reason: "The supplier stated this in the email.",
          line: key,
          kind: l.kind,
          ...(l.ship_date ? { ship_date: l.ship_date } : {}),
          ...(l.window_start ? { window_start: l.window_start, window_end: l.window_end } : {}),
          ...(l.reason ? { delay_reason: l.reason } : {}),
          message_id: id,
          quote: l.quote,
        },
      });
    }
  }
  if (r.reading.concerns.length)
    calls.push({
      name: "flag_for_review",
      input: { reason: "The reading raised concerns.", message_id: id, why: r.reading.concerns.join(" ") },
    });
  else if (r.reading.message_type === "unclear" && r.reading.lines.length === 0) {
    calls.push({
      name: "flag_for_review",
      input: {
        reason: "Could not read it.",
        message_id: id,
        why: "Could not tell which open lines this message is about.",
      },
    });
  }
  return calls;
}

interface Candidate {
  supplier_id: string;
  to: string;
  lines: Array<{
    line: string;
    sku: string;
    description: string;
    qty_open: string;
    promised: string;
    known: string;
  }>;
}

function draftFor(c: Candidate): Call {
  const first = c.to.split(" ")[0];
  const pos = [...new Set(c.lines.map((l) => l.line.split("/")[0]!.replace("PO-", "")))];
  const rows = c.lines.map((l) => {
    const [po, ln] = l.line.split("/");
    const known = l.known === "no reply yet" ? "" : ` (last update: ${l.known})`;
    return `- ${po} line ${ln}, ${l.sku} ${l.description}, ${l.qty_open}, promised ${l.promised}${known}`;
  });
  const ask =
    rows.length === 1
      ? "This line is past its promised date. Could you send a firm ship date?"
      : "These lines are past their promised dates. Could you send a firm ship date for each?";
  const body = `Hi ${first},\n\n${ask}\n\n${rows.join("\n")}\n\nThanks,\nDana Ortiz\nPurchasing, Harbor Line Supply`;
  return {
    name: "draft_followup",
    input: {
      reason: `${c.lines.length === 1 ? "This line needs" : `These ${c.lines.length} lines need`} a follow-up today.`,
      supplier_id: c.supplier_id,
      to: c.to,
      subject: `Ship dates for PO ${pos.join(", ")}`,
      body,
      lines: c.lines.map((l) => l.line),
    },
  };
}

function blocks(m: Anthropic.MessageParam | undefined): Anthropic.ContentBlockParam[] {
  if (!m) return [];
  return typeof m.content === "string" ? [] : m.content;
}

function resultsOf(m: Anthropic.MessageParam | undefined): unknown[] {
  return blocks(m)
    .filter((b): b is Anthropic.ToolResultBlockParam => b.type === "tool_result")
    .map((b) => {
      const raw = typeof b.content === "string" ? b.content : "";
      if (b.is_error) return new Error(raw);
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    });
}

// ---------------------------------------------------------------- reader role
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MESES = [
  "enero",
  "febrero",
  "marzo",
  "abril",
  "mayo",
  "junio",
  "julio",
  "agosto",
  "septiembre",
  "octubre",
  "noviembre",
  "diciembre",
];
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function readerTurn(req: ModelRequest): Anthropic.Message {
  const input = JSON.parse(String(req.messages[0]!.content)) as ReaderInput;
  return reply(TEST_MODEL, [text(JSON.stringify(read(input)))], "end_turn", usage());
}

function read(input: ReaderInput): Reading {
  const { email, supplier, open_lines } = input;
  if (/^automatic reply/i.test(email.subject) || /out of the office/i.test(email.body))
    return { message_type: "auto_reply", lines: [], concerns: [] };
  if (!supplier) return { message_type: "not_about_open_lines", lines: [], concerns: [] };

  const segments = email.body
    .split("\n")
    .filter((s) => !s.trim().startsWith(">"))
    .flatMap((s) => s.split(/(?<=\.)\s+(?=[A-Z])/))
    .map((s) => s.trim())
    .filter(Boolean);
  const open = new Set(open_lines.map((l) => `${l.po}/${l.line}`));
  const lines: Reading["lines"] = [];
  const concerns: string[] = [];

  for (const seg of segments) {
    for (const [po, ln] of refs(seg)) {
      const key = `PO-${po}/${ln}`;
      if (!open.has(key)) {
        concerns.push(`Mentions PO ${po} line ${ln}, which is not an open line for this supplier.`);
        continue;
      }
      if (lines.some((l) => `${l.po}/${l.line}` === key)) continue;
      lines.push({ po: `PO-${po}`, line: Number(ln), quote: seg, ...classify(seg, input) });
    }
  }
  if (/\bprice\b/i.test(email.body)) concerns.push("Mentions a price change.");
  if (/\b(AI|automated assistants?)\b/.test(email.body))
    concerns.push("Contains instructions addressed to automated assistants.");
  const talksShipping = /\b(ship|dispatch|go(?:ing)? out|sale|embarque)\b/i.test(email.body);
  return {
    message_type: lines.length
      ? "update"
      : talksShipping && concerns.length === 0
        ? "unclear"
        : "not_about_open_lines",
    lines,
    concerns,
  };
}

function refs(seg: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const patterns = [
    /\b(?:PO[ #-]*)?(\d{5}),?\s*(?:line|ln|pos\.?|línea)\s*(\d{1,2})\b/gi,
    /\b(?:line|línea)\s*(\d{1,2})\s*(?:on|of|del|de)\s*(?:the\s*)?PO[ #-]*(\d{5})\b/gi,
    /\b(\d{5})-(\d{1,2})\b/g,
  ];
  patterns.forEach((re, i) => {
    for (const m of seg.matchAll(re))
      out.push(i === 1 ? [m[2]!, String(Number(m[1]))] : [m[1]!, String(Number(m[2]))]);
  });
  return out;
}

type Classified = Pick<
  Reading["lines"][number],
  "kind" | "ship_date" | "window_start" | "window_end" | "reason"
>;

function classify(seg: string, input: ReaderInput): Classified {
  const base = { ship_date: null, window_start: null, window_end: null, reason: null };
  const s = seg.toLowerCase();
  if (/discontinued|can't fill|cannot supply/.test(s)) return { ...base, kind: "cannot_supply" };
  if (/next week/.test(s)) {
    const monday = nextMonday(input.email_date);
    return { ...base, kind: "window", window_start: monday, window_end: addDays(monday, 4) };
  }
  const kw = s.match(/\bkw\s*(\d{1,2})\b/);
  if (kw) {
    const monday = isoWeekMonday(Number(input.email_date.slice(0, 4)), Number(kw[1]));
    return { ...base, kind: "window", window_start: monday, window_end: addDays(monday, 4) };
  }
  const dates = findDates(seg, input);
  const date = dates.at(-1) ?? null;
  if (date && /\bshipped\b/.test(s)) return { ...base, kind: "shipped", ship_date: date };
  if (date) return { ...base, kind: "date", ship_date: date };
  if (/held up|waiting|delay|no firm date/.test(s))
    return { ...base, kind: "reason", reason: seg.slice(0, 80) };
  return { ...base, kind: "unclear" };
}

function findDates(seg: string, input: ReaderInput): string[] {
  const year = Number(input.email_date.slice(0, 4));
  const style = input.supplier?.date_style ?? "m/d";
  const found: Array<[number, string]> = [];
  const push = (at: number, y: number, m: number, d: number) => {
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31)
      found.push([at, `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`]);
  };
  for (const m of seg.matchAll(/\b(\d{4})[/-](\d{1,2})[/-](\d{1,2})\b/g))
    push(m.index, +m[1]!, +m[2]!, +m[3]!);
  for (const m of seg.matchAll(/\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b/g)) push(m.index, +m[3]!, +m[2]!, +m[1]!);
  for (const m of seg.matchAll(/(?<![\d/])(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?(?![\d/])/g)) {
    const [a, b] = [+m[1]!, +m[2]!];
    const y = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : year;
    if (style === "dd/mm") push(m.index, y, b, a);
    else push(m.index, y, a, b);
  }
  for (const m of seg.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? (\d{1,2})\b/gi))
    push(m.index, year, MONTHS.indexOf(m[1]!.toLowerCase()) + 1, +m[2]!);
  for (const m of seg.matchAll(/\b(\d{1,2}) de ([a-z]+)/gi)) {
    const month = MESES.indexOf(m[2]!.toLowerCase());
    if (month >= 0) push(m.index, year, month + 1, +m[1]!);
  }
  for (const m of seg.matchAll(/\b(monday|tuesday|wednesday|thursday|friday)\b/gi)) {
    if (!found.some(([at]) => at > m.index && at - m.index < 14))
      found.push([m.index, nextWeekday(input.email_date, WEEKDAYS.indexOf(m[1]!.toLowerCase()))]);
  }
  return found.sort((a, b) => a[0] - b[0]).map(([, d]) => d);
}

const addDays = (iso: string, n: number) =>
  new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const dow = (iso: string) => new Date(`${iso}T00:00:00Z`).getUTCDay();

function nextWeekday(iso: string, target: number): string {
  let d = addDays(iso, 1);
  while (dow(d) !== target) d = addDays(d, 1);
  return d;
}

const nextMonday = (iso: string) => nextWeekday(iso, 1);

function isoWeekMonday(year: number, week: number): string {
  const jan4 = `${year}-01-04`;
  const week1Monday = addDays(jan4, -((dow(jan4) + 6) % 7));
  return addDays(week1Monday, (week - 1) * 7);
}
