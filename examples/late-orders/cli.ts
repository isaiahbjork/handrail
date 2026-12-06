import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { decide } from "../../src/approvals.ts";
import { formatReport, regressions } from "../../src/eval.ts";
import { Ledger } from "../../src/ledger.ts";
import { describeModelError } from "../../src/model.ts";
import { startServer } from "../../src/server.ts";
import { lateOrdersAgent } from "./agent.ts";
import { HERE, loadOperator, RECORDINGS, runDay, tapeFor, Workspace, type Mode } from "./day.ts";
import { evaluate, loadGolden } from "./eval.ts";
import { consoleDay, consoleManifest, exportForConsole } from "./export.ts";
import { createOrdersServer } from "./mcp.ts";
import { reportMarkdown, type MorningReport } from "./report.ts";
import { gist } from "./steps.ts";
import { Store } from "./store.ts";
import { SampleData } from "./data.ts";

const HELP = `late-orders: the handrail worked example

  sample [--through DAY]          Run every day with the test model (no key), with tapes. Workspace: sample
  record [--through DAY]          Run every day with Claude and write tapes to examples/late-orders/recordings
  replay [DAY] [--tapes DIR]      Re-run taped days, no key (default: the committed Claude recording;
                                  --tapes .handrail/sample/tapes for the sample run). Workspace: replay
  run DAY                         One live day; drafts wait for a person. Workspace: live
  eval [--ws NAME] [--gate] [--golden FILE]   Score a workspace against evals/golden.yaml (or FILE)
  show DAY [--ws NAME]            Print one day's run, step by step
  report DAY [--ws NAME]          Print one day's morning report
  approvals [--ws NAME]           List drafts waiting for a decision
  approve ID [--body FILE] [--note TEXT] [--ws NAME]
  reject ID --note TEXT [--ws NAME]
  release ID [--ws NAME]          Put an approval stuck in "deciding" (the process died mid-send) back to pending
  serve [--ws NAME] [--port N]    Local console, approvals API and MCP over HTTP
  mcp [--ws NAME]                 MCP server on stdio (for Claude Desktop)
  export [--ws NAME] [--out DIR] [--compare NAME]
                                  JSON for the static console; --compare adds another workspace's score

Workspaces live in .handrail/<name> in the repo (or $HANDRAIL_HOME). The default is "sample".
--data DIR (or $HANDRAIL_DATA) runs against your own history instead of the sample data.`;

const { positionals, values: flags } = parseArgs({
  allowPositionals: true,
  options: {
    ws: { type: "string" },
    through: { type: "string" },
    tapes: { type: "string" },
    gate: { type: "boolean" },
    json: { type: "string" },
    body: { type: "string" },
    note: { type: "string" },
    port: { type: "string" },
    out: { type: "string" },
    data: { type: "string" },
    golden: { type: "string" },
    compare: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});

if (existsSync(join(HERE, "../../.env"))) process.loadEnvFile(join(HERE, "../../.env"));

const [command = "help", arg] = positionals;
// Your own history in the fixtures layout (see examples/late-orders/README.md, "Run it on your own data").
if (flags.data) process.env.HANDRAIL_DATA = resolve(flags.data);
// Paths hang off the repo, not the current directory, so Claude Desktop can start the MCP server from anywhere.
const ROOT = resolve(HERE, "../..");
const wsDir = (name: string) => resolve(process.env.HANDRAIL_HOME ?? join(ROOT, ".handrail"), name);
const money = (n: number) => `$${n.toFixed(4)}`;

async function main(): Promise<number> {
  switch (command) {
    case "sample":
      return runAll("test", "sample");
    case "record":
      return runAll("record", "recorded");
    case "replay":
      return replay(arg);
    case "run": {
      const ws = new Workspace(wsDir("live"));
      const day = need(arg, "run DAY");
      const r = await runDay(ws, day, { mode: "live", tapePath: join(ws.dir, "tapes", `${day}.jsonl`) });
      console.log(
        `${day}: ${r.run.status}, ${r.approvals.length} drafts waiting, ${money(r.run.cost_usd)}. Approve with: npm run late-orders -- approvals --ws live`,
      );
      return 0;
    }
    case "eval":
      return runEval(flags.ws ?? "sample");
    case "show":
      return show(need(arg, "show DAY"), flags.ws ?? "sample");
    case "report": {
      const ws = new Workspace(wsDir(flags.ws ?? "sample"));
      const report = ws.store.report<MorningReport>(need(arg, "report DAY"));
      console.log(
        report ? reportMarkdown(report) : `No report for ${arg} in workspace ${flags.ws ?? "sample"}.`,
      );
      return report ? 0 : 1;
    }
    case "approvals": {
      const ws = new Workspace(wsDir(flags.ws ?? "sample"));
      const pending = ws.ledger.approvals({ status: "pending" });
      if (!pending.length) console.log("Nothing waiting.");
      for (const a of pending) {
        const p = JSON.parse(a.preview ?? a.input) as { to: string; subject: string; body: string };
        console.log(
          `\n${a.id}  ${a.tool}  (${ws.ledger.run(a.run_id).label})\nTo: ${p.to}\nSubject: ${p.subject}\n\n${p.body}\n`,
        );
      }
      return 0;
    }
    case "approve":
    case "reject": {
      const ws = new Workspace(wsDir(flags.ws ?? "sample"));
      const id = need(arg, `${command} ID`);
      const input = flags.body ? { body: readFileSync(flags.body, "utf8") } : undefined;
      const result = await decide(
        id,
        command === "approve"
          ? { action: "approve", input, by: process.env.USER ?? "cli", note: flags.note }
          : {
              action: "reject",
              by: process.env.USER ?? "cli",
              note: need(flags.note, "reject ID --note TEXT"),
            },
        { ledger: ws.ledger, tools: lateOrdersAgent.tools, app: ws.appForApproval(id) },
      );
      console.log(`${result.id}: ${result.status}${result.final_input ? " with edits" : ""}`);
      return 0;
    }
    case "release": {
      const ws = new Workspace(wsDir(flags.ws ?? "sample"));
      const id = need(arg, "release ID");
      const a = ws.ledger.approval(id);
      if (a.status !== "deciding") throw new Error(`${id} is ${a.status}, not stuck in deciding.`);
      ws.ledger.releaseApproval(id);
      console.log(
        `${id} is pending again. Check the outbox or the mail server before approving it a second time.`,
      );
      return 0;
    }
    case "serve":
      return serveConsole(flags.ws ?? "sample", Number(flags.port ?? 4317));
    case "mcp": {
      const { data, store, asOf } = readOnly(flags.ws ?? "sample");
      await createOrdersServer(data, store, asOf).connect(new StdioServerTransport());
      return new Promise(() => {});
    }
    case "export": {
      const name = flags.ws ?? "sample";
      const ws = new Workspace(wsDir(name));
      const golden = loadGolden(flags.golden);
      const report = await evaluate(ws, golden, sourceOf(name));
      // The same days scored for another workspace (the test model next to Claude, say), shown beside the score.
      const other = flags.compare
        ? await evaluate(new Workspace(wsDir(flags.compare)), golden, sourceOf(flags.compare))
        : undefined;
      const out = flags.out ? resolve(flags.out) : join(ROOT, "console/public/data");
      exportForConsole(
        ws,
        out,
        { source: describeWorkspace(name).source, label: labelOf(name), live: false },
        other
          ? { ...report, compare: { source: other.source, model: other.model, summary: other.summary } }
          : report,
      );
      console.log(`Wrote ${out}`);
      return 0;
    }
    default:
      console.log(HELP);
      return command === "help" || flags.help ? 0 : 1;
  }
}

async function runAll(mode: Mode, name: string): Promise<number> {
  if (mode === "record" && !process.env.ANTHROPIC_API_KEY) {
    console.error(
      'record needs ANTHROPIC_API_KEY (in .env or the environment). See "Live runs and recordings" in the README for what it costs.',
    );
    return 1;
  }
  const ws = new Workspace(wsDir(name), { fresh: true });
  const operator = loadOperator();
  const maxTotal = Number(process.env.HANDRAIL_RECORD_MAX_USD ?? 10);
  let total = 0;
  const days = ws.data.days().filter((d) => !flags.through || d <= flags.through);
  for (const day of days) {
    // The last morning's drafts are left for a person, so the console opens on a live inbox.
    // Recordings of the sample data are meant to be committed; recordings of your own data never land in the repo.
    const tapes = mode === "record" && !process.env.HANDRAIL_DATA ? RECORDINGS : join(ws.dir, "tapes");
    const r = await runDay(ws, day, {
      mode,
      operator: day === days.at(-1) ? undefined : operator,
      tapePath: tapeFor(tapes, day),
    });
    total += r.run.cost_usd;
    console.log(
      `${day}  ${r.run.status.padEnd(9)} ${String(r.run.turns).padStart(2)} turns  ${String(r.run.tool_calls).padStart(3)} tool calls  ${String(r.approvals.length).padStart(2)} drafts  ${money(r.run.cost_usd)}`,
    );
    if (r.run.status !== "completed") return 1;
    if (total > maxTotal) {
      console.error(`Stopped: total spend ${money(total)} passed HANDRAIL_RECORD_MAX_USD (${maxTotal}).`);
      return 1;
    }
  }
  console.log(`Done. Total ${money(total)}. Workspace: ${ws.dir}`);
  return 0;
}

async function replay(through: string | undefined): Promise<number> {
  const dir = resolve(flags.tapes ?? RECORDINGS);
  const taped = existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
        .map((f) => f.slice(0, 10))
    : [];
  const days = taped.filter((d) => !through || d <= through).sort();
  if (days.length === 0) {
    console.error(
      `No tapes in ${dir}.\nThe Claude recording lives in examples/late-orders/recordings (\`npm run record\` writes it again; needs ANTHROPIC_API_KEY).\nTo replay the test-model run instead: npm run sample && npm run replay -- --tapes .handrail/sample/tapes`,
    );
    return 1;
  }
  const ws = new Workspace(wsDir("replay"), { fresh: true });
  for (const day of days) {
    const r = await runDay(ws, day, { mode: "replay", tapePath: tapeFor(dir, day) });
    console.log(
      `${day}  replayed exactly: ${r.run.turns} turns, ${r.run.tool_calls} tool calls, ${r.decided} decisions, recorded cost ${money(r.run.cost_usd)}`,
    );
  }
  console.log();
  return show(days.at(-1)!, "replay");
}

function show(day: string, name: string): number {
  const ws = new Workspace(wsDir(name));
  const run = ws.ledger.runs({ label: day }).at(-1);
  if (!run) {
    console.error(`No run for ${day} in workspace ${name}.`);
    return 1;
  }
  console.log(
    `${day}  ${run.model}  ${run.status}  ${run.turns} turns  ${run.tool_calls} tool calls  ${money(run.cost_usd)}\n`,
  );
  for (const s of ws.ledger.steps(run.id)) {
    const nested = s.kind === "model" && s.parent_seq !== null;
    const what =
      s.kind === "model"
        ? `${s.model} ${nested ? `(inside step ${s.parent_seq})` : s.status}`
        : `${s.name} ${s.status}`;
    const cost = s.cost_usd ? `  ${money(s.cost_usd)}` : "";
    const ms = s.latency_ms !== null ? `  ${s.latency_ms} ms` : "";
    const kind = nested ? "  model" : s.kind;
    console.log(
      `${String(s.seq).padStart(3)}  ${kind.padEnd(8)} ${what}${ms}${cost}${s.reason ? `\n       ${s.reason}` : ""}${gist(s) ? `\n       > ${gist(s)}` : ""}`,
    );
  }
  if (run.summary) console.log(`\n${run.summary}`);
  return 0;
}

async function runEval(name: string): Promise<number> {
  const ws = new Workspace(wsDir(name));
  if (ws.ledger.runs().length === 0) {
    console.error(`Workspace ${name} has no runs. Run \`npm run sample\` (or replay) first.`);
    return 1;
  }
  const report = await evaluate(ws, loadGolden(flags.golden), sourceOf(name));
  console.log(formatReport(report));
  writeFileSync(flags.json ?? join(ws.dir, "eval.json"), JSON.stringify(report, null, 2));
  if (flags.gate) {
    const baselines = JSON.parse(readFileSync(join(HERE, "evals", "baseline.json"), "utf8")) as Record<
      string,
      { passed: number; critical: number }
    >;
    const baseline = baselines[name];
    if (!baseline) {
      console.error(
        `No baseline for workspace ${name}. Add this to examples/late-orders/evals/baseline.json and commit it:\n  "${name}": { "passed": ${report.summary.passed}, "critical": ${report.summary.critical} }`,
      );
      return 1;
    }
    const worse = regressions(report, baseline);
    if (worse.length) {
      console.error(`\nEval regressed: ${worse.join("; ")}.`);
      return 1;
    }
    console.log(
      `\nNo regression against the baseline (${baseline.passed} passed, ${baseline.critical} critical).`,
    );
  }
  return 0;
}

function serveConsole(name: string, port: number): number {
  const ws = new Workspace(wsDir(name));
  const { data, store, asOf } = readOnly(name);
  const server = startServer({
    ledger: ws.ledger,
    port,
    token: process.env.HANDRAIL_TOKEN,
    staticDir: join(ROOT, "console/dist"),
    decide: (id, input) =>
      decide(id, input, { ledger: ws.ledger, tools: lateOrdersAgent.tools, app: ws.appForApproval(id) }),
    routes(app) {
      // The same shapes the static export writes, built live from the workspace.
      app.get("/data/manifest.json", (c) =>
        c.json(
          consoleManifest(ws, {
            source: describeWorkspace(name).source,
            label: labelOf(name),
            live: true,
          }),
        ),
      );
      app.get("/data/runs/:file", (c) => {
        const day = consoleDay(ws, c.req.param("file").replace(/\.json$/, ""));
        return day ? c.json(day) : c.json({ error: "No run that day." }, 404);
      });
      app.get("/data/eval.json", async (c) =>
        c.json(await evaluate(ws, loadGolden(flags.golden), sourceOf(name))),
      );
    },
    async mcp(request) {
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await createOrdersServer(data, store, asOf).connect(transport);
      return transport.handleRequest(request);
    },
  });
  console.log(
    `Console  ${server.url}/#token=${server.token}\nMCP      ${server.url}/mcp  (Authorization: Bearer ${server.token})`,
  );
  return 0;
}

/** The order data and the agent's records, opened read-only for MCP. */
function readOnly(name: string) {
  const path = join(wsDir(name), "ledger.sqlite");
  if (!existsSync(path)) throw new Error(`No workspace at ${wsDir(name)}. Run \`npm run sample\` first.`);
  const data = new SampleData(process.env.HANDRAIL_DATA ?? join(HERE, "fixtures"));
  const store = new Store(new Ledger(path, { readonly: true }).db);
  return { data, store, asOf: process.env.HANDRAIL_AS_OF ?? data.days().at(-1)! };
}

/** What a workspace holds, from the models its runs actually used, never from its name alone. */
function describeWorkspace(name: string) {
  const ws = new Workspace(wsDir(name));
  const test = ws.ledger.runs().some((r) => r.model === "test-model");
  const replayed = name === "replay";
  const kind = test ? "test-model run" : "Claude run";
  return {
    source: (test ? "test-model" : name === "live" ? "live" : "recorded") as
      "test-model" | "recorded" | "live",
    eval: `${name === "live" ? "live workspace" : "sample data"}, ${kind}${replayed ? ", replayed" : ""}`,
    label:
      name === "live"
        ? "Live workspace"
        : test
          ? `Sample data · test model (deterministic rules, not Claude)${replayed ? ", replayed from tapes" : ""}`
          : `Sample data · recorded Claude run${replayed ? ", replayed" : ""}`,
  };
}
const sourceOf = (name: string) => describeWorkspace(name).eval;
const labelOf = (name: string) => describeWorkspace(name).label;

function need(value: string | undefined, usage: string): string {
  if (!value) throw new Error(`Usage: ${usage}`);
  return value;
}

main().then(
  (code) => {
    if (command !== "serve" && command !== "mcp") process.exit(code);
  },
  (error: unknown) => {
    console.error(describeModelError(error));
    process.exit(1);
  },
);
