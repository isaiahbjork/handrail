import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { ModelRequest } from "./tape.ts";

/**
 * - auto: runs as soon as the model calls it.
 * - needs_approval: the call is validated and queued; it runs only when a person approves it.
 * - blocked: the call is refused and logged with its full input. The tool stays visible to the
 *   model, so moving a tool between auto and blocked does not change the prompt or the prompt
 *   cache. (needs_approval adds one sentence to the tool's description.)
 */
export type Policy = "auto" | "needs_approval" | "blocked";

/** What a tool gets besides its input. `app` is whatever the agent's owner passes in. */
export interface ToolContext<App> {
  app: App;
  runId: string;
  /** A metered model call: taped, priced, counted against the run's caps and written to the ledger. */
  model(req: ModelRequest, label: string): Promise<Anthropic.Message>;
}

export interface Tool<App = unknown, Input = any> {
  name: string;
  description: string;
  input: z.ZodType<Input>;
  policy: Policy;
  run(input: Input, ctx: ToolContext<App>): Promise<unknown> | unknown;
  /**
   * Runs before the call executes or is queued. Throw ToolError to send the model back with a
   * reason, so a person never has to review a draft that could not be carried out.
   */
  check?(input: Input, ctx: ToolContext<App>): Promise<void> | void;
  /** What the approver sees for a queued call (an email, a refund). Defaults to the input. */
  preview?(input: Input): unknown;
  /** Input fields a person may change when approving, e.g. ["subject", "body"]. Everything else stays as proposed. */
  editable?: string[];
}

/** Thrown by a tool for a problem the model can fix (unknown id, failed check). Anything else fails the run. */
export class ToolError extends Error {
  override name = "ToolError";
}

export function defineTool<App, Input>(tool: Tool<App, Input>): Tool<App, Input> {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name)) {
    throw new Error(`Tool name "${tool.name}" must match ^[a-zA-Z0-9_-]{1,64}$ (the Messages API rule).`);
  }
  return tool;
}

const REASON = {
  type: "string",
  description: "One sentence on why you are making this call. It is shown to the person reviewing the run.",
} as const;

/**
 * The tool as the Messages API sees it. Every tool gets a required `reason` argument, so each
 * step in the ledger carries the model's own one-line explanation.
 */
export function toApiTool(tool: Tool<any, any>): Anthropic.Tool {
  const schema = z.toJSONSchema(tool.input, { target: "draft-7" }) as {
    properties?: Record<string, unknown>;
    required?: string[];
  };
  if ("reason" in (schema.properties ?? {})) {
    throw new Error(
      `Tool "${tool.name}" declares its own "reason" field; that name is reserved for the ledger.`,
    );
  }
  return {
    name: tool.name,
    description:
      tool.policy === "needs_approval"
        ? `${tool.description} A person approves this before it takes effect.`
        : tool.description,
    input_schema: {
      type: "object",
      properties: { reason: REASON, ...schema.properties },
      required: ["reason", ...(schema.required ?? [])],
      additionalProperties: false,
    },
  };
}

/** Splits the model's raw input into the logged reason and the tool's own arguments. */
export function splitReason(raw: unknown): { reason: string; args: Record<string, unknown> } {
  const { reason, ...args } = (raw ?? {}) as Record<string, unknown>;
  return { reason: typeof reason === "string" ? reason.trim() : "", args };
}

export function formatIssues(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.length ? i.path.join(".") : "input"}: ${i.message}`).join("; ");
}
