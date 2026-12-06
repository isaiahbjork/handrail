import { z } from "zod";

export const Caps = z.object({
  /** Total spend for the run, across every model call (including calls made inside tools). */
  maxUsd: z.number().positive(),
  /** Input + output tokens, cache reads and writes included. */
  maxTokens: z.number().int().positive(),
  maxToolCalls: z.number().int().positive(),
  /** Model turns in the agent loop. */
  maxTurns: z.number().int().positive(),
});
export type Caps = z.infer<typeof Caps>;

export interface Spend {
  usd: number;
  tokens: number;
  toolCalls: number;
  turns: number;
}

/** Tracks spend for one run and says which cap, if any, has been reached. */
export class Budget {
  readonly caps: Caps;
  readonly spent: Spend = { usd: 0, tokens: 0, toolCalls: 0, turns: 0 };

  constructor(caps: Caps) {
    this.caps = Caps.parse(caps);
  }

  addModelCall(usd: number, tokens: number, { turn }: { turn: boolean }): void {
    this.spent.usd += usd;
    this.spent.tokens += tokens;
    if (turn) this.spent.turns += 1;
  }

  addToolCall(): void {
    this.spent.toolCalls += 1;
  }

  /** The first cap reached, as a sentence for the ledger, or null while under every cap. */
  exceeded(): string | null {
    const { caps, spent } = this;
    if (spent.usd >= caps.maxUsd) return `dollar cap reached ($${spent.usd.toFixed(4)} of $${caps.maxUsd})`;
    if (spent.tokens >= caps.maxTokens) return `token cap reached (${spent.tokens} of ${caps.maxTokens})`;
    if (spent.turns >= caps.maxTurns) return `turn cap reached (${spent.turns} of ${caps.maxTurns})`;
    return null;
  }

  toolCallsLeft(): number {
    return this.caps.maxToolCalls - this.spent.toolCalls;
  }
}
