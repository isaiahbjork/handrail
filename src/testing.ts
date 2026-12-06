import type Anthropic from "@anthropic-ai/sdk";
import type { Model } from "./model.ts";
import type { ModelRequest } from "./tape.ts";

/**
 * Builders for test doubles. A test double answers with well-formed Messages API responses
 * so the runtime is exercised exactly as in a live run, minus the network.
 */

export function text(value: string): Anthropic.TextBlock {
  return { type: "text", text: value, citations: null };
}

export function toolUse(id: string, name: string, input: Record<string, unknown>): Anthropic.ToolUseBlock {
  return { type: "tool_use", id, name, input, caller: { type: "direct" } };
}

export function usage(input = 0, output = 0): Anthropic.Usage {
  return {
    input_tokens: input,
    output_tokens: output,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation: null,
    inference_geo: null,
    output_tokens_details: null,
    server_tool_use: null,
    service_tier: null,
    speed: null,
  };
}

export function reply(
  model: string,
  content: Anthropic.ContentBlock[],
  stop: Anthropic.StopReason = content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn",
  tokens: Anthropic.Usage = usage(),
): Anthropic.Message {
  return {
    id: `msg_test_${Math.abs(hashCode(JSON.stringify(content))).toString(36)}`,
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: stop,
    stop_sequence: null,
    stop_details: null,
    container: null,
    diagnostics: null,
    usage: tokens,
  };
}

/** A test double that answers each request with the next scripted response. */
export function scriptedModel(
  script: Array<Anthropic.Message | ((req: ModelRequest) => Anthropic.Message)>,
): Model & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    requests,
    async create(req) {
      requests.push(structuredClone(req));
      const next = script.shift();
      if (!next) throw new Error(`The scripted model ran out of responses at request ${requests.length}.`);
      return typeof next === "function" ? next(req) : next;
    },
  };
}

function hashCode(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return h;
}
