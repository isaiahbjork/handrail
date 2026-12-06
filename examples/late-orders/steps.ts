/** One line on what a ledger step did, so `late-orders show` reads without opening the JSON. */
export function gist(s: {
  kind: string;
  name: string | null;
  status: string;
  input: string | null;
  output: string | null;
}): string | null {
  const input = s.input ? (JSON.parse(s.input) as Record<string, unknown>) : {};
  const output = s.output ? (JSON.parse(s.output) as Record<string, unknown>) : {};
  if (s.kind === "decision")
    return `${s.status.replace(/_/g, " ")} by ${String(input.by)}${input.edited ? " (edited)" : ""}`;
  if (s.kind !== "tool") return null;
  if ("error" in output) return String(output.error);
  if (s.name === "record_line_update") return `${String(output.recorded)}: ${String(output.status)}`;
  if (s.name === "flag_for_review") return `${String(input.line ?? "message")}: ${String(input.why)}`;
  if (s.name === "draft_followup")
    return `to ${String(input.to)}: ${String(input.subject)} (${(input.lines as string[]).join(", ")})`;
  if (s.name === "read_reply")
    return String((output.message as { subject?: string } | undefined)?.subject ?? "");
  return null;
}
