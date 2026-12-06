import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";

/**
 * A tape (cassette) holds everything non-deterministic about a run, in order:
 * model responses, tool results and the human decisions that followed.
 *
 * - record: calls through and appends each entry.
 * - replay: serves model responses from the file with no API key, re-runs tools and checks
 *   their results match, and stops with a ReplayDivergence as soon as anything differs.
 */

export interface Decision {
  /** Step number of the approval inside its run. Stable across replays, unlike ids. */
  step: number;
  action: "approve" | "reject";
  /** Edited tool input, when the person changed the draft before approving. */
  input?: Record<string, unknown>;
  by: string;
  note?: string;
}

export interface Fingerprint {
  model: string;
  system: string;
  tools: string;
  params: string;
  messages: string[];
}

export type TapeEntry =
  | { type: "header"; version: 1; label: string; recorded_at: string; meta?: Record<string, unknown> }
  | { type: "model"; fingerprint: Fingerprint; latency_ms: number; response: Anthropic.Message }
  | { type: "tool"; name: string; input: string; result: unknown }
  | { type: "decision"; decision: Decision };

export type ModelRequest = Anthropic.MessageCreateParamsNonStreaming;

export interface Tape {
  readonly mode: "record" | "replay" | "off";
  /** What the recording was made with (model ids, say), from the tape's header. */
  readonly meta?: Record<string, unknown>;
  model(
    req: ModelRequest,
    call: () => Promise<Anthropic.Message>,
  ): Promise<{ response: Anthropic.Message; latencyMs: number }>;
  tool(name: string, input: unknown, run: () => Promise<unknown>): Promise<unknown>;
  /**
   * Record mode: records `live`. Replay mode: with no argument, returns the next recorded decision
   * (null when there are none left); with an argument, does nothing, because the decision being
   * applied came off the tape already.
   */
  decision(live?: Decision): Decision | null;
  close(): void;
}

export class ReplayDivergence extends Error {
  override name = "ReplayDivergence";
  readonly index: number;
  readonly detail: string;

  constructor(index: number, detail: string) {
    super(`Replay diverged at tape entry ${index}: ${detail}`);
    this.index = index;
    this.detail = detail;
  }
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
      );
    }
    return v;
  });
}

export function hash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex").slice(0, 16);
}

export function fingerprint(req: ModelRequest): Fingerprint {
  const { model, system, tools, messages, ...params } = req;
  return {
    model,
    system: hash(system ?? null),
    tools: hash(tools ?? null),
    params: hash(params),
    messages: messages.map(hash),
  };
}

function explain(recorded: Fingerprint, now: Fingerprint): string {
  if (recorded.model !== now.model) return `model changed (${recorded.model} -> ${now.model})`;
  if (recorded.system !== now.system) return "the system prompt changed";
  if (recorded.tools !== now.tools) return "the tool definitions changed";
  if (recorded.params !== now.params)
    return "request parameters changed (max_tokens, effort, output format...)";
  const n = Math.min(recorded.messages.length, now.messages.length);
  for (let i = 0; i < n; i++) {
    if (recorded.messages[i] !== now.messages[i]) return `message ${i} of the conversation differs`;
  }
  return `the conversation has ${now.messages.length} messages, the recording had ${recorded.messages.length}`;
}

export function readTape(path: string): TapeEntry[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as TapeEntry);
}

export function recordTape(
  path: string,
  label: string,
  meta?: Record<string, unknown>,
  now: () => Date = () => new Date(),
): Tape {
  const entries: TapeEntry[] = [
    { type: "header", version: 1, label, recorded_at: now().toISOString(), ...(meta ? { meta } : {}) },
  ];
  return {
    mode: "record",
    meta,
    async model(req, call) {
      const started = performance.now();
      const response = await call();
      const latencyMs = Math.round(performance.now() - started);
      entries.push({ type: "model", fingerprint: fingerprint(req), latency_ms: latencyMs, response });
      return { response, latencyMs };
    },
    async tool(name, input, run) {
      const result = await run();
      entries.push({
        type: "tool",
        name,
        input: hash(input),
        result: JSON.parse(JSON.stringify(result ?? null)),
      });
      return result;
    },
    decision(live) {
      if (!live) return null;
      entries.push({ type: "decision", decision: live });
      return live;
    },
    close() {
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
      renameSync(tmp, path);
    },
  };
}

export function replayTape(path: string): Tape {
  const entries = readTape(path);
  const header = entries[0]?.type === "header" ? entries[0] : undefined;
  let cursor = header ? 1 : 0;

  function next<T extends TapeEntry["type"]>(type: T, what: string): Extract<TapeEntry, { type: T }> {
    const entry = entries[cursor];
    if (!entry) throw new ReplayDivergence(cursor, `the run asked for ${what}, but the recording has ended`);
    if (entry.type !== type)
      throw new ReplayDivergence(
        cursor,
        `the run asked for ${what}, the recording has a ${entry.type} entry here`,
      );
    cursor += 1;
    return entry as Extract<TapeEntry, { type: T }>;
  }

  return {
    mode: "replay",
    meta: header?.meta,
    async model(req) {
      const index = cursor;
      const entry = next("model", `a ${req.model} response`);
      const now = fingerprint(req);
      if (hash(entry.fingerprint) !== hash(now))
        throw new ReplayDivergence(index, explain(entry.fingerprint, now));
      return { response: entry.response, latencyMs: entry.latency_ms };
    },
    async tool(name, input, run) {
      // Run first: a tool's own model calls were recorded before the tool's result.
      const result = await run();
      const index = cursor;
      const entry = next("tool", `the result of ${name}`);
      if (entry.name !== name)
        throw new ReplayDivergence(index, `the run called ${name}, the recording called ${entry.name}`);
      if (entry.input !== hash(input))
        throw new ReplayDivergence(index, `${name} was called with different input`);
      if (canonicalJson(JSON.parse(JSON.stringify(result ?? null))) !== canonicalJson(entry.result)) {
        throw new ReplayDivergence(
          index,
          `${name} returned different data than the recording (did the fixtures or the tool change?)`,
        );
      }
      return result;
    },
    decision(live) {
      // decide() reports the decision it is applying; the runner already took it off the tape.
      if (live) return live;
      const entry = entries[cursor];
      if (entry?.type !== "decision") return null;
      cursor += 1;
      return entry.decision;
    },
    close() {
      if (cursor < entries.length) {
        throw new ReplayDivergence(
          cursor,
          `the run finished but ${entries.length - cursor} recorded entries were never used`,
        );
      }
    },
  };
}

/** For unit tests and one-off calls: nothing is written or read. */
export const noTape: Tape = {
  mode: "off",
  async model(_req, call) {
    const started = performance.now();
    const response = await call();
    return { response, latencyMs: Math.round(performance.now() - started) };
  },
  tool: (_name, _input, run) => run(),
  decision: (live) => live ?? null,
  close() {},
};
