/** The shapes `late-orders export` writes and `late-orders serve` returns. */

export interface DaySummary {
  day: string;
  run_id: string;
  status: string;
  model: string;
  cost_usd: number;
  tokens: number;
  turns: number;
  tool_calls: number;
  updates: number;
  flags: number;
  late: number | null;
}

export interface ApprovalSummary {
  id: string;
  day: string;
  supplier_id: string;
  supplier: string;
  subject: string;
  lines: number;
  status: "pending" | "deciding" | "approved" | "rejected";
  edited: boolean;
  decided_by: string | null;
}

export interface Manifest {
  agent: string;
  source: "test-model" | "recorded" | "live";
  label: string;
  live: boolean;
  generated_at: string;
  days: DaySummary[];
  approvals: ApprovalSummary[];
}

export interface Run {
  id: string;
  label: string;
  model: string;
  mode: string;
  status: string;
  stop_reason: string | null;
  summary: string | null;
  started_at: string;
  ended_at: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
  tool_calls: number;
  turns: number;
}

export interface Step {
  seq: number;
  at: string;
  kind: "model" | "tool" | "decision" | "note";
  name: string | null;
  policy: string | null;
  status: string;
  reason: string | null;
  input: unknown;
  output: unknown;
  model: string | null;
  latency_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  cost_usd: number | null;
  parent_seq: number | null;
}

export interface Draft {
  supplier_id: string;
  to: string;
  subject: string;
  body: string;
  lines: string[];
}

export interface Approval {
  id: string;
  run_id: string;
  step: number;
  tool: string;
  supplier: string;
  input: Draft;
  preview: Draft | null;
  reason: string | null;
  status: "pending" | "deciding" | "approved" | "rejected";
  final_input: Draft | null;
  decided_by: string | null;
  decided_at: string | null;
  note: string | null;
  result: { sent?: boolean; message_id?: string } | null;
  created_at: string;
}

export interface ReportLine {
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
}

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
  not_opened?: Array<{ message_id: string; label: string }>;
  lines: ReportLine[];
}

export interface DayFile {
  run: Run;
  steps: Step[];
  approvals: Approval[];
  report: MorningReport | null;
}

export interface EvalCase {
  id: string;
  group: string;
  day: string;
  title: string;
  expected: string;
  actual: string;
  pass: boolean;
  severity?: "critical" | "missed" | "minor";
  note?: string;
}

export interface EvalReport {
  agent: string;
  source: string;
  model: string;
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
  compare?: { source: string; model: string; summary: EvalReport["summary"] };
}
