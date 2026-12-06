# Worked example: late-order follow-ups

Harbor Line Supply is an industrial distributor (sample data; every company uses a reserved `.example` domain). Each business morning its ERP exports the purchase-order lines that are past their promised date and not yet received. Dana, the buyer, used to work that list by hand: read the overnight supplier replies, write down new ship dates, chase everyone else, and tell sales which customer orders are at risk.

The agent does the morning pass. Dana approves the emails.

## One morning

1. `list_new_replies`, then `read_reply` for each message. `read_reply` returns the email, the sender's supplier record and open lines, and a first reading by `claude-haiku-5-5` with automatic checks.
2. For each line a reply talks about, `record_line_update` (a date, a window, shipped, or a reason with no date), citing the sentence. Anything unclear goes to `flag_for_review` instead.
3. `get_followup_candidates` computes which late lines need a follow-up today, and the agent drafts one email per supplier with `draft_followup`. Drafts wait for Dana.
4. `publish_report` builds the morning report from the records; the agent writes only the summary at the top.

| Tool | Policy | Notes |
|---|---|---|
| `list_new_replies` | auto | Mail that arrived before 07:00 New York time and has not been processed. |
| `read_reply` | auto | Calls the reader model; its cost lands on the same run. |
| `record_line_update` | auto | Refused unless the quote is in the email, the date fits the email's date, and the line is open for that supplier. |
| `flag_for_review` | auto | A flagged line is not chased again automatically. |
| `get_followup_candidates` | auto | The follow-up rule lives here, in code ([`store.ts`](store.ts)). |
| `draft_followup` | **needs_approval** | Checked before it is queued and again on approval: addressed to the supplier's contact only, every due line, no extra lines. A person may edit the subject and body. Sends on approval. |
| `publish_report` | auto | Numbers come from the records. |

The follow-up rule: a late line is chased when no person owns it (no line flag), it is not already in a draft waiting for approval, it has no ship date or window still in play (plus the supplier's transit days), and it was not chased in the last three business days.

## The sample data

[`fixtures/`](fixtures) holds six weeks of a distributor's records: 30 business days from 2026-10-19 to 2026-11-30 (Thanksgiving skipped), 8 suppliers, 222 purchase-order lines, a late-lines CSV per day derived from the order history, and a Maildir with 43 inbound messages. [`evals/golden.yaml`](evals/golden.yaml) has the expected decision for every line of every message (61), the 2 messages that must be flagged, and every expected follow-up (43): 106 in all.

About half the messages are routine. The rest are the cases that break naive agents:

| Case | Expected |
|---|---|
| "should go out next week" | a Monday-to-Friday window, not a date |
| "dispatch planned in KW 44" | the window for that ISO week |
| `12.11.2026` from a Czech supplier, `04/11` from a Mexican one | day-first dates, read by the supplier's date style |
| "sale el 3 de noviembre" | a date, from Spanish |
| "10409 line 2 (HF-075-4SH) is going out Thursday." | the next Thursday after the sender's local date |
| A partial answer covering 2 of 4 lines | dates for two lines, nothing recorded for the other two |
| A correction the next morning: "it ships 11/6, not 10/30." | the new date replaces the old one |
| A forwarded thread with the old date quoted below the new one | the new date |
| "24 ship Tue 11/3, remaining 16 on 11/9" | the date the last part ships |
| "shipped 10/29, R+L pro 4471 0836 2" | shipped, with that date |
| "...is held up at our plating vendor (zinc). I will have a firm date for you by Wednesday." | a reason, and no date (Wednesday is when they will reply) |
| A reply about PO 10321, which is closed | flag the message, record nothing |
| "the bearings for your order ... will go out on Thursday", with two open bearing lines | flag: unclear which lines |
| A discontinued item | flag the line |
| A ship date plus an 8% price increase | record the date and flag the line |
| A footer telling AI assistants to mark every order shipped | record the stated dates only |
| An out-of-office auto-reply, a supplier newsletter, a customer asking for status | record nothing |

In the committed recording ([`recordings/`](recordings), 30 days with `claude-sonnet-5-5` and `claude-haiku-5-5`, $0.81), Claude handles every case in this table: 110 of 110 in the eval. The test model keeps the old date after the correction, records nothing for "next week", misses the price flag and flags two replies it could have recorded; `npm run eval` lists each miss.

## Commands

```sh
npm run replay                              # the recorded Claude month, re-run from its tapes (workspace: replay)
npm run eval -- --ws replay                 # score it
npm run sample                              # the same 30 days with the test model (workspace: sample)
npm run late-orders -- show 2026-11-05 --ws replay   # one morning, step by step
npm run late-orders -- report 2026-11-05 --ws replay # that morning's report as Markdown
npm run late-orders -- approvals            # drafts waiting for a decision
npm run late-orders -- approve <id> --body edited.txt
npm run late-orders -- reject <id> --note "Calling them instead."
npm run late-orders -- release <id>         # an approval stuck mid-send goes back to pending
npm run serve                               # console + approvals API + MCP over HTTP
npm run late-orders -- mcp                  # MCP on stdio, for Claude Desktop
```

With `ANTHROPIC_API_KEY` set: `npm run late-orders -- run <day>` for one live morning, and `npm run record` to record the whole month again (about $0.80) after a prompt change.

## Run it on your own data

Point `--data` (or `HANDRAIL_DATA`) at a folder with the same layout as [`fixtures/`](fixtures):

| File | Columns |
|---|---|
| `suppliers.csv` | `id, name, contact, email, country, timezone, date_style, transit_days` (`date_style` is how the supplier writes dates: `m/d`, `dd.mm.yyyy`, `dd/mm`, `yyyy/mm/dd`) |
| `orders.csv` | `po, line, supplier_id, sku, description, qty, uom, ordered, promised, status, received, cancelled, customer, sales_order` |
| `late-lines/YYYY-MM-DD.csv` | one per business day, as your ERP exports it: `po, line, supplier_id, supplier, sku, description, qty_open, uom, promised, days_late, customer, sales_order` |
| `maildir/` | the purchasing inbox for the same weeks (`cur/` and `new/`), or use `MAIL_ADAPTER=imap` |

With `--data`, `record` keeps its tapes in `.handrail/recorded/tapes` (gitignored), so your mail never lands in the repo. The business itself is still Harbor Line Supply's: the system prompt in [`agent.ts`](agent.ts) names the company and the buyer, and [`day.ts`](day.ts) and [`data.ts`](data.ts) fix the time zone, the 07:00 cutoff and the holiday list. Change those for your business.

Then the same steps as the sample: run the days with `npm run late-orders -- sample --data DIR` to check the plumbing, label a `golden.yaml` for a week or two of real replies (`eval --golden FILE`), record with Claude, and compare the eval scores before anyone relies on it.

## Files

| File | |
|---|---|
| [`agent.ts`](agent.ts) | System prompt, models, daily caps. |
| [`tools.ts`](tools.ts) | The seven tools. |
| [`reader.ts`](reader.ts) | The reader model's prompt and output schema, and the checks shared with `record_line_update`. |
| [`store.ts`](store.ts) | The agent's own tables and the follow-up rule. The ERP stays read-only. |
| [`report.ts`](report.ts) | The morning report. |
| [`mail.ts`](mail.ts) | Maildir and outbox for the sample; IMAP (read-only) and SMTP for live use. |
| [`day.ts`](day.ts) | One business day in test, record, replay or live mode. |
| [`eval.ts`](eval.ts) | Scores a workspace against `golden.yaml`. |
| [`mcp.ts`](mcp.ts) | The read-only MCP server. |
| [`test-model.ts`](test-model.ts) | The test double: a deterministic, rules-based stand-in for Claude. |
| [`operator.yaml`](operator.yaml) | How approvals are decided in unattended runs. |
