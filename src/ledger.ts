import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";

/**
 * The ledger: one SQLite file that answers "what did it do, and why?".
 * Every model call, tool call, approval and decision is a row. Rows are only appended, except
 * that a step is completed once when its tool returns, a run gets its final status, and an
 * approval gets its decision.
 */

export type RunStatus = "running" | "completed" | "stopped" | "refused" | "failed";
export type StepKind = "model" | "tool" | "decision" | "note";
/** "deciding" is held while an approved tool runs, so two people approving at once cannot both send. */
export type ApprovalStatus = "pending" | "deciding" | "approved" | "rejected";

export interface Run {
  id: string;
  agent: string;
  label: string;
  mode: string;
  model: string;
  started_at: string;
  ended_at: string | null;
  status: RunStatus;
  stop_reason: string | null;
  summary: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
  tool_calls: number;
  turns: number;
}

export interface Step {
  run_id: string;
  seq: number;
  at: string;
  kind: StepKind;
  name: string | null;
  policy: string | null;
  status: string;
  reason: string | null;
  input: string | null;
  output: string | null;
  model: string | null;
  latency_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  cost_usd: number | null;
  parent_seq: number | null;
}

export type NewStep = Partial<Omit<Step, "run_id" | "seq" | "at" | "input" | "output">> & {
  kind: StepKind;
  status: string;
  input?: unknown;
  output?: unknown;
};

export interface Approval {
  id: string;
  run_id: string;
  step: number;
  tool: string;
  input: string;
  preview: string | null;
  reason: string | null;
  status: ApprovalStatus;
  final_input: string | null;
  decided_by: string | null;
  decided_at: string | null;
  note: string | null;
  result: string | null;
  created_at: string;
}

const SCHEMA = `
create table if not exists runs (
  id text primary key,
  agent text not null,
  label text not null,
  mode text not null,
  model text not null,
  started_at text not null,
  ended_at text,
  status text not null,
  stop_reason text,
  summary text,
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  cache_read_tokens integer not null default 0,
  cache_write_tokens integer not null default 0,
  cost_usd real not null default 0,
  tool_calls integer not null default 0,
  turns integer not null default 0
);
create table if not exists steps (
  run_id text not null references runs(id),
  seq integer not null,
  at text not null,
  kind text not null check (kind in ('model', 'tool', 'decision', 'note')),
  name text,
  policy text,
  status text not null,
  reason text,
  input text,
  output text,
  model text,
  latency_ms integer,
  input_tokens integer,
  output_tokens integer,
  cache_read_tokens integer,
  cache_write_tokens integer,
  cost_usd real,
  parent_seq integer,
  primary key (run_id, seq)
);
create table if not exists approvals (
  id text primary key,
  run_id text not null references runs(id),
  step integer not null,
  tool text not null,
  input text not null,
  preview text,
  reason text,
  status text not null check (status in ('pending', 'deciding', 'approved', 'rejected')),
  final_input text,
  decided_by text,
  decided_at text,
  note text,
  result text,
  created_at text not null
);
create index if not exists approvals_status on approvals(status);
`;

const json = (value: unknown): string | null => (value === undefined ? null : JSON.stringify(value));
const id = (prefix: string) => `${prefix}_${randomBytes(6).toString("hex")}`;

export class Ledger {
  readonly db: Database.Database;
  private readonly now: () => Date;

  constructor(
    path: string,
    { now = () => new Date(), readonly = false }: { now?: () => Date; readonly?: boolean } = {},
  ) {
    if (path !== ":memory:" && !readonly) mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { readonly, fileMustExist: readonly });
    this.now = now;
    if (!readonly) {
      this.db.pragma("journal_mode = WAL");
      this.db.exec(SCHEMA);
    }
  }

  private stamp(): string {
    return this.now().toISOString();
  }

  startRun(run: { agent: string; label: string; mode: string; model: string }): string {
    const runId = id("run");
    this.db
      .prepare(
        `insert into runs (id, agent, label, mode, model, started_at, status) values (?, ?, ?, ?, ?, ?, 'running')`,
      )
      .run(runId, run.agent, run.label, run.mode, run.model, this.stamp());
    return runId;
  }

  addStep(runId: string, step: NewStep): number {
    const { seq } = this.db
      .prepare(`select coalesce(max(seq), 0) + 1 as seq from steps where run_id = ?`)
      .get(runId) as { seq: number };
    this.db
      .prepare(
        `insert into steps (run_id, seq, at, kind, name, policy, status, reason, input, output, model, latency_ms,
           input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, parent_seq)
         values (@run_id, @seq, @at, @kind, @name, @policy, @status, @reason, @input, @output, @model, @latency_ms,
           @input_tokens, @output_tokens, @cache_read_tokens, @cache_write_tokens, @cost_usd, @parent_seq)`,
      )
      .run({
        run_id: runId,
        seq,
        at: this.stamp(),
        kind: step.kind,
        name: step.name ?? null,
        policy: step.policy ?? null,
        status: step.status,
        reason: step.reason ?? null,
        input: json(step.input),
        output: json(step.output),
        model: step.model ?? null,
        latency_ms: step.latency_ms ?? null,
        input_tokens: step.input_tokens ?? null,
        output_tokens: step.output_tokens ?? null,
        cache_read_tokens: step.cache_read_tokens ?? null,
        cache_write_tokens: step.cache_write_tokens ?? null,
        cost_usd: step.cost_usd ?? null,
        parent_seq: step.parent_seq ?? null,
      });
    return seq;
  }

  /** Fills in a step that was opened before its work finished (a tool call that makes its own model calls). */
  completeStep(
    runId: string,
    seq: number,
    end: { status: string; output?: unknown; latency_ms?: number },
  ): void {
    this.db
      .prepare(`update steps set status = ?, output = ?, latency_ms = ? where run_id = ? and seq = ?`)
      .run(end.status, json(end.output), end.latency_ms ?? null, runId, seq);
  }

  /** Closes a run and rolls its steps up into the run's totals. */
  finishRun(
    runId: string,
    end: { status: Exclude<RunStatus, "running">; stopReason?: string; summary?: string },
  ): Run {
    this.db
      .prepare(
        `update runs set
           ended_at = @ended_at, status = @status, stop_reason = @stop_reason, summary = @summary,
           input_tokens = (select coalesce(sum(input_tokens), 0) from steps where run_id = @id),
           output_tokens = (select coalesce(sum(output_tokens), 0) from steps where run_id = @id),
           cache_read_tokens = (select coalesce(sum(cache_read_tokens), 0) from steps where run_id = @id),
           cache_write_tokens = (select coalesce(sum(cache_write_tokens), 0) from steps where run_id = @id),
           cost_usd = (select coalesce(sum(cost_usd), 0) from steps where run_id = @id),
           tool_calls = (select count(*) from steps where run_id = @id and kind = 'tool'),
           turns = (select count(*) from steps where run_id = @id and kind = 'model' and parent_seq is null)
         where id = @id`,
      )
      .run({
        id: runId,
        ended_at: this.stamp(),
        status: end.status,
        stop_reason: end.stopReason ?? null,
        summary: end.summary ?? null,
      });
    return this.run(runId);
  }

  createApproval(a: {
    runId: string;
    step: number;
    tool: string;
    input: unknown;
    preview: unknown;
    reason: string;
  }): string {
    const approvalId = id("apr");
    this.db
      .prepare(
        `insert into approvals (id, run_id, step, tool, input, preview, reason, status, created_at)
         values (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        approvalId,
        a.runId,
        a.step,
        a.tool,
        JSON.stringify(a.input),
        json(a.preview),
        a.reason,
        this.stamp(),
      );
    return approvalId;
  }

  /** Atomically moves a pending approval to "deciding". False if someone else got there first. */
  claimApproval(approvalId: string): boolean {
    return (
      this.db
        .prepare(`update approvals set status = 'deciding' where id = ? and status = 'pending'`)
        .run(approvalId).changes === 1
    );
  }

  /** Puts a claimed approval back to pending, when its check or its tool failed. */
  releaseApproval(approvalId: string): void {
    this.db
      .prepare(`update approvals set status = 'pending' where id = ? and status = 'deciding'`)
      .run(approvalId);
  }

  /** Records the decision on a claimed approval. */
  decideApproval(
    approvalId: string,
    d: { status: "approved" | "rejected"; finalInput?: unknown; by: string; note?: string; result?: unknown },
  ): void {
    const changed = this.db
      .prepare(
        `update approvals set status = ?, final_input = ?, decided_by = ?, decided_at = ?, note = ?, result = ?
         where id = ? and status = 'deciding'`,
      )
      .run(
        d.status,
        json(d.finalInput),
        d.by,
        this.stamp(),
        d.note ?? null,
        json(d.result),
        approvalId,
      ).changes;
    if (changed !== 1) throw new Error(`Approval ${approvalId} was not claimed for a decision.`);
  }

  run(runId: string): Run {
    const row = this.db.prepare(`select * from runs where id = ?`).get(runId) as Run | undefined;
    if (!row) throw new Error(`No run with id ${runId}.`);
    return row;
  }

  runs(filter: { agent?: string; label?: string } = {}): Run[] {
    return this.db
      .prepare(
        `select * from runs where (@agent is null or agent = @agent) and (@label is null or label = @label) order by started_at, rowid`,
      )
      .all({ agent: filter.agent ?? null, label: filter.label ?? null }) as Run[];
  }

  steps(runId: string): Step[] {
    return this.db.prepare(`select * from steps where run_id = ? order by seq`).all(runId) as Step[];
  }

  approval(approvalId: string): Approval {
    const row = this.db.prepare(`select * from approvals where id = ?`).get(approvalId) as
      Approval | undefined;
    if (!row) throw new Error(`No approval with id ${approvalId}.`);
    return row;
  }

  approvals(filter: { status?: ApprovalStatus; runId?: string } = {}): Approval[] {
    return this.db
      .prepare(
        `select * from approvals where (@status is null or status = @status) and (@run is null or run_id = @run) order by created_at, rowid`,
      )
      .all({ status: filter.status ?? null, run: filter.runId ?? null }) as Approval[];
  }

  close(): void {
    this.db.close();
  }
}
