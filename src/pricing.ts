import type Anthropic from "@anthropic-ai/sdk";

/** USD per million tokens. Cache writes are the 5-minute TTL rate. */
export interface Price {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

/**
 * Anthropic first-party list prices (checked 2026-12). Haiku 5.5 costs five times as much above
 * 100K prompt tokens; this agent stays far below that, so only the base tier is listed.
 */
export const PRICES: Readonly<Record<string, Price>> = {
  "claude-sonnet-5-5": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  "claude-opus-5-5": { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  // The deterministic test double. It costs nothing, and saying so keeps the dollar cap honest.
  "test-model": { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
};

export function priceFor(model: string): Price {
  const price = PRICES[model];
  if (!price) {
    throw new Error(
      `No price for model "${model}". Add it to PRICES in src/pricing.ts so the dollar cap can be enforced.`,
    );
  }
  return price;
}

export function costOf(model: string, usage: Anthropic.Usage): number {
  const p = priceFor(model);
  const usd =
    usage.input_tokens * p.input +
    usage.output_tokens * p.output +
    (usage.cache_creation_input_tokens ?? 0) * p.cacheWrite +
    (usage.cache_read_input_tokens ?? 0) * p.cacheRead;
  return usd / 1_000_000;
}
