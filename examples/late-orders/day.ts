import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { runAgent, type RunResult } from "../../src/agent.ts";
import { decide } from "../../src/approvals.ts";
import { Ledger } from "../../src/ledger.ts";
import { anthropicModel, noModel, type Model } from "../../src/model.ts";
import { noTape, recordTape, replayTape, type Tape } from "../../src/tape.ts";
import { AGENT_MODEL, DAILY_CAPS, dayPrompt, lateOrdersAgent, READER_MODEL } from "./agent.ts";
import { SampleData, zonedInstant } from "./data.ts";
import {
  ImapMailbox,
  MaildirMailbox,
  OutboxTransport,
  SmtpTransport,
  type Mailbox,
  type Transport,
} from "./mail.ts";
import { Store } from "./store.ts";
import { createTestModel, TEST_MODEL } from "./test-model.ts";
import type { LateOrdersApp } from "./tools.ts";

export const HERE = fileURLToPath(new URL(".", import.meta.url));
export const FIXTURES = join(HERE, "fixtures");
export const RECORDINGS = join(HERE, "recordings");
export const FROM = "Dana Ortiz <purchasing@harborline.example>";
export const TIME_ZONE = "America/New_York";

/**
 * - test: the deterministic test model, operator.yaml decides approvals. No key, no cost.
 * - record: real models, operator.yaml decides approvals, everything written to a tape.
 * - replay: models and decisions come from the tape. No key.
 * - live: real models; approvals wait for a person in the console or the CLI.
 */
export type Mode = "test" | "record" | "replay" | "live";

export class Workspace {
  readonly dir: string;
  readonly ledger: Ledger;
  readonly store: Store;
  readonly data: SampleData;
  readonly mailbox: Mailbox;
  readonly outbox: Transport;

  /** `data` is a folder in the fixtures layout: suppliers.csv, orders.csv, late-lines/DAY.csv and maildir/. */
  constructor(dir: string, opts: { fresh?: boolean; data?: string } = {}) {
    if (opts.fresh) rmSync(dir, { recursive: true, force: true });
    this.dir = dir;
    this.ledger = new Ledger(join(dir, "ledger.sqlite"));
    this.store = new Store(this.ledger.db);
    this.data = new SampleData(opts.data ?? process.env.HANDRAIL_DATA ?? FIXTURES);
    const imap = process.env.MAIL_ADAPTER === "imap";
    this.mailbox = imap
      ? new ImapMailbox(required("IMAP_URL"), {
          domains: this.data.suppliers.map((s) => s.email.split("@")[1]!),
          since: new Date(`${this.data.days()[0]}T00:00:00Z`),
        })
      : new MaildirMailbox(join(this.data.dir, "maildir"));
    this.outbox = imap ? new SmtpTransport(required("SMTP_URL")) : new OutboxTransport(join(dir, "outbox"));
  }

  /** `now` is the sending clock; test, record and replay runs pin it to the morning of `day`. */
  app(day: string, readerModel: string, now: () => Date = () => new Date()): LateOrdersApp {
    return {
      day,
      data: this.data,
      store: this.store,
      mailbox: this.mailbox,
      outbox: this.outbox,
      readerModel,
      from: process.env.MAIL_FROM ?? FROM,
      timeZone: TIME_ZONE,
      listed: new Map(),
      opened: new Set(),
      drafts: (runId) =>
        this.ledger
          .approvals({ runId })
          .filter((a) => a.tool === "draft_followup")
          .map((a) => {
            const d = JSON.parse(a.input) as { supplier_id: string; lines: string[]; subject: string };
            return { supplier_id: d.supplier_id, lines: d.lines, subject: d.subject };
          }),
      waiting: () =>
        new Set(
          this.ledger
            .approvals({ status: "pending" })
            .filter((a) => a.tool === "draft_followup")
            .flatMap((a) => (JSON.parse(a.input) as { lines: string[] }).lines),
        ),
      now,
    };
  }

  /** The app to decide a queued approval with: the newest business day processed, real sending clock. */
  appForApproval(approvalId: string): LateOrdersApp {
    // Re-check against the newest morning this workspace has processed: the ERP's latest view of
    // what is still late, not the view from the day the draft was queued.
    const queued = this.ledger.run(this.ledger.approval(approvalId).run_id).label;
    const newest =
      this.ledger
        .runs()
        .map((r) => r.label)
        .sort()
        .at(-1) ?? queued;
    return this.app(newest > queued ? newest : queued, READER_MODEL);
  }

  close(): void {
    this.ledger.close();
  }
}

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set (MAIL_ADAPTER=imap needs IMAP_URL and SMTP_URL).`);
  return v;
}

// ---------------------------------------------------------------- operator decisions (test and record modes)
const Operator = z.object({
  decisions: z.array(
    z.object({
      day: z.string(),
      supplier: z.string(),
      action: z.enum(["approve", "reject"]),
      append: z.string().optional(),
      note: z.string().optional(),
    }),
  ),
});
export type Operator = z.infer<typeof Operator>;

export function loadOperator(path = join(HERE, "operator.yaml")): Operator {
  // yaml parses bare dates as strings when told to keep them as written
  return Operator.parse(parseYaml(readFileSync(path, "utf8"), { schema: "core" }));
}

/** Inserts a sentence before the sign-off, the way a person edits a draft before sending it. */
export function appendBeforeSignOff(body: string, sentence: string): string {
  const parts = body.trimEnd().split("\n\n");
  if (parts.length < 2) return `${body.trimEnd()}\n\n${sentence}`;
  return [...parts.slice(0, -1), sentence, parts.at(-1)!].join("\n\n");
}

// ---------------------------------------------------------------- one business day
export interface DayOptions {
  mode: Mode;
  /** record: where to write the tape. replay: where to read it. */
  tapePath?: string;
  operator?: Operator;
  model?: Model;
  /** Model ids; defaults are the test model in test mode and the configured Claude models otherwise. */
  models?: { agent: string; reader: string };
}

export interface DayResult extends RunResult {
  decided: number;
}

export async function runDay(ws: Workspace, day: string, opts: DayOptions): Promise<DayResult> {
  const test = opts.mode === "test";
  const replay = opts.mode === "replay" ? replayTape(needTape(opts.tapePath)) : null;
  // A replay uses the models the tape was recorded with.
  const recorded = replay?.meta?.models as { agent: string; reader: string } | undefined;
  const models =
    opts.models ??
    recorded ??
    (test ? { agent: TEST_MODEL, reader: TEST_MODEL } : { agent: AGENT_MODEL, reader: READER_MODEL });
  const agent = { ...lateOrdersAgent, model: models.agent };
  // Live sends use the real clock; everything that must replay exactly sends at 09:00 that morning.
  const morning = zonedInstant(day, "09:00", TIME_ZONE);
  const app = ws.app(day, models.reader, opts.mode === "live" ? undefined : () => morning);
  const model = opts.model ?? (test ? createTestModel() : replay ? noModel : anthropicModel());
  const tape: Tape =
    replay ?? (opts.tapePath ? recordTape(opts.tapePath, `late-orders ${day}`, { models }) : noTape);

  const result = await runAgent(agent, dayPrompt(day), {
    ledger: ws.ledger,
    model,
    app,
    caps: DAILY_CAPS,
    label: day,
    mode: opts.mode,
    tape,
  });
  // Only messages the agent opened count as processed; one it listed but skipped comes back tomorrow.
  if (result.run.status === "completed") ws.store.markProcessed(app.opened, day, result.run.id);

  let decided = 0;
  const decideOpts = { ledger: ws.ledger, tools: agent.tools, app, tape };
  if (opts.mode === "replay") {
    for (let d = tape.decision(); d; d = tape.decision()) {
      const approval = ws.ledger.approvals({ runId: result.run.id }).find((a) => a.step === d.step);
      if (!approval)
        throw new Error(
          `The tape has a decision for step ${d.step}, but the replayed run queued nothing there.`,
        );
      await decide(approval.id, d, decideOpts);
      decided++;
    }
  } else if (opts.operator) {
    for (const id of result.approvals) {
      const input = JSON.parse(ws.ledger.approval(id).input) as { supplier_id: string; body: string };
      const rule = opts.operator.decisions.find((r) => r.day === day && r.supplier === input.supplier_id);
      const by = "operator.yaml";
      if (rule?.action === "reject") await decide(id, { action: "reject", by, note: rule.note }, decideOpts);
      else if (rule?.append)
        await decide(
          id,
          { action: "approve", by, input: { body: appendBeforeSignOff(input.body, rule.append) } },
          decideOpts,
        );
      else await decide(id, { action: "approve", by }, decideOpts);
      decided++;
    }
  }
  tape.close();
  return { ...result, decided };
}

function needTape(path: string | undefined): string {
  if (!path || !existsSync(path)) {
    throw new Error(
      `No tape at ${path ?? "(none)"}. \`npm run sample\` writes tapes for the test model; \`npm run record\` records Claude (needs ANTHROPIC_API_KEY).`,
    );
  }
  return path;
}

export const tapeFor = (dir: string, day: string) => join(dir, `${day}.jsonl`);
