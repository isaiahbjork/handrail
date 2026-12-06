import Anthropic from "@anthropic-ai/sdk";
import type { ModelRequest } from "./tape.ts";

/**
 * The one thing the runtime needs from a model: the Messages API's create call.
 * Live runs use the Anthropic SDK; tests use a deterministic double with the same shape.
 */
export interface Model {
  create(req: ModelRequest): Promise<Anthropic.Message>;
}

export function anthropicModel(client: Anthropic = new Anthropic()): Model {
  return { create: (req) => client.messages.create(req) };
}

/** A model for replays: any request that reaches it means the tape did not have the answer. */
export const noModel: Model = {
  create(req) {
    return Promise.reject(
      new Error(`No model is attached to this run, but it asked ${req.model} for a response.`),
    );
  },
};

/** Turns SDK errors into one actionable line for the CLI and the ledger. */
export function describeModelError(error: unknown): string {
  if (error instanceof Anthropic.AuthenticationError) {
    return "The Anthropic API rejected the key. Set ANTHROPIC_API_KEY in .env (replays, evals and the test model need no key).";
  }
  if (error instanceof Anthropic.NotFoundError) return `Unknown model or endpoint: ${error.message}`;
  if (error instanceof Anthropic.RateLimitError)
    return "Rate limited by the Anthropic API after retries. Try again shortly.";
  if (error instanceof Anthropic.APIConnectionError)
    return "Could not reach the Anthropic API (network error).";
  if (error instanceof Anthropic.APIError)
    return `Anthropic API error ${error.status ?? ""}: ${error.message}`.trim();
  return error instanceof Error ? error.message : String(error);
}
