import type Database from "better-sqlite3";
import { addBusinessDays, businessDaysBetween, lineKey, type LateLine, type Supplier } from "./data.ts";

/**
 * The agent's own records, kept next to the ledger in the same SQLite file. The ERP stays
 * read-only: new ship dates live here and in the morning report until a buyer keys them in.
 */

export type StatusKind = "date" | "window" | "shipped" | "reason";

export interface LineEvent {
  id: number;
  run_id: string;
  day: string;
  po: string;
  line: number;
  kind: StatusKind;
  ship_date: string | null;
  window_start: string | null;
  window_end: string | null;
  reason: string | null;
  note: string | null;
  message_id: string;
  quote: string;
}

export interface Flag {
  id: number;
  run_id: string;
  day: string;
  message_id: string;
  /** Who sent the message: the supplier's name, or the From address for anyone else. */
  source: string;
  po: string | null;
  line: number | null;
  why: string;
}

export interface Chase {
  day: string;
  supplier_id: string;
  po: string;
  line: number;
  message_id: string;
}

/** Days before a line can be chased again, and the rest of the follow-up rule, in one place. */
export const CHASE_EVERY_BUSINESS_DAYS = 3;

const SCHEMA = `
create table if not exists lo_line_events (
  id integer primary key,
  run_id text not null,
  day text not null,
  po text not null,
  line integer not null,
  kind text not null check (kind in ('date', 'window', 'shipped', 'reason')),
  ship_date text,
  window_start text,
  window_end text,
  reason text,
  note text,
  message_id text not null,
  quote text not null
);
create table if not exists lo_flags (
  id integer primary key,
  run_id text not null,
  day text not null,
  message_id text not null,
  source text not null,
  po text,
  line integer,
  why text not null
);
create table if not exists lo_processed (
  message_id text primary key,
  day text not null,
  run_id text not null
);
create table if not exists lo_chases (
  id integer primary key,
  day text not null,
  supplier_id text not null,
  po text not null,
  line integer not null,
  message_id text not null
);
create table if not exists lo_reports (
  day text not null,
  run_id text not null,
  report text not null,
  primary key (day, run_id)
);
`;

export class Store {
  readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
    if (!db.readonly) db.exec(SCHEMA);
  }

  addEvent(e: Omit<LineEvent, "id">): LineEvent {
    const { lastInsertRowid } = this.db
      .prepare(
        `insert into lo_line_events (run_id, day, po, line, kind, ship_date, window_start, window_end, reason, note, message_id, quote)
         values (@run_id, @day, @po, @line, @kind, @ship_date, @window_start, @window_end, @reason, @note, @message_id, @quote)`,
      )
      .run(e);
    return { ...e, id: Number(lastInsertRowid) };
  }

  addFlag(f: Omit<Flag, "id">): Flag {
    const { lastInsertRowid } = this.db
      .prepare(
        `insert into lo_flags (run_id, day, message_id, source, po, line, why) values (@run_id, @day, @message_id, @source, @po, @line, @why)`,
      )
      .run(f);
    return { ...f, id: Number(lastInsertRowid) };
  }

  markProcessed(messageIds: Iterable<string>, day: string, runId: string): void {
    const insert = this.db.prepare(
      `insert or ignore into lo_processed (message_id, day, run_id) values (?, ?, ?)`,
    );
    this.db.transaction(() => {
      for (const id of messageIds) insert.run(id, day, runId);
    })();
  }

  processed(): Set<string> {
    return new Set(
      (this.db.prepare(`select message_id from lo_processed`).all() as { message_id: string }[]).map(
        (r) => r.message_id,
      ),
    );
  }

  addChases(rows: Chase[]): void {
    const insert = this.db.prepare(
      `insert into lo_chases (day, supplier_id, po, line, message_id) values (@day, @supplier_id, @po, @line, @message_id)`,
    );
    this.db.transaction(() => rows.forEach((r) => insert.run(r)))();
  }

  events(filter: { day?: string; messageId?: string; po?: string; line?: number } = {}): LineEvent[] {
    return this.db
      .prepare(
        `select * from lo_line_events
         where (@day is null or day = @day) and (@message_id is null or message_id = @message_id)
           and (@po is null or po = @po) and (@line is null or line = @line)
         order by id`,
      )
      .all({
        day: filter.day ?? null,
        message_id: filter.messageId ?? null,
        po: filter.po ?? null,
        line: filter.line ?? null,
      }) as LineEvent[];
  }

  flags(filter: { day?: string; messageId?: string } = {}): Flag[] {
    return this.db
      .prepare(
        `select * from lo_flags where (@day is null or day = @day) and (@message_id is null or message_id = @message_id) order by id`,
      )
      .all({ day: filter.day ?? null, message_id: filter.messageId ?? null }) as Flag[];
  }

  chases(filter: { po?: string; line?: number } = {}): Chase[] {
    return this.db
      .prepare(
        `select day, supplier_id, po, line, message_id from lo_chases where (@po is null or po = @po) and (@line is null or line = @line) order by id`,
      )
      .all({ po: filter.po ?? null, line: filter.line ?? null }) as Chase[];
  }

  /** Latest status for a line (the newest event wins) and whether a person owns it (a line flag). */
  status(line: { po: string; line: number }): { latest: LineEvent | null; flagged: boolean } {
    const latest =
      (this.db
        .prepare(`select * from lo_line_events where po = ? and line = ? order by id desc limit 1`)
        .get(line.po, line.line) as LineEvent | undefined) ?? null;
    const flagged = !!this.db
      .prepare(`select 1 from lo_flags where po = ? and line = ? limit 1`)
      .get(line.po, line.line);
    return { latest, flagged };
  }

  lastChase(line: { po: string; line: number }): string | null {
    const row = this.db
      .prepare(`select max(day) as day from lo_chases where po = ? and line = ?`)
      .get(line.po, line.line) as { day: string | null };
    return row.day;
  }

  saveReport(day: string, runId: string, report: unknown): void {
    this.db
      .prepare(`insert or replace into lo_reports (day, run_id, report) values (?, ?, ?)`)
      .run(day, runId, JSON.stringify(report));
  }

  report<T>(day: string): T | null {
    const row = this.db
      .prepare(`select report from lo_reports where day = ? order by rowid desc limit 1`)
      .get(day) as { report: string } | undefined;
    return row ? (JSON.parse(row.report) as T) : null;
  }

  /**
   * The follow-up rule. A late line is chased when nobody owns it (no line flag), it has no
   * date that is still in play (ship date or window end plus the supplier's transit days), and
   * it was not chased in the last CHASE_EVERY_BUSINESS_DAYS business days. Lines already in a
   * draft waiting for approval are left out by the caller.
   */
  needsFollowUp(line: LateLine, supplier: Supplier, day: string): boolean {
    const { latest, flagged } = this.status(line);
    if (flagged) return false;
    const until =
      latest?.kind === "window"
        ? latest.window_end
        : latest?.kind === "date" || latest?.kind === "shipped"
          ? latest.ship_date
          : null;
    if (until && day <= addBusinessDays(until, supplier.transit_days)) return false;
    const last = this.lastChase(line);
    return !last || businessDaysBetween(last, day) >= CHASE_EVERY_BUSINESS_DAYS;
  }

  /** One recorded update, as it read when it was recorded. */
  describeEvent(e: LineEvent): string {
    if (e.kind === "date") return `ships ${e.ship_date}`;
    if (e.kind === "window") return `ships ${e.window_start} to ${e.window_end} (not firm)`;
    if (e.kind === "shipped") return `shipped ${e.ship_date}`;
    return `delayed: ${e.reason}`;
  }

  /** A line's current status: its newest update, unless a person owns it. */
  describe(line: { po: string; line: number }): string {
    const { latest, flagged } = this.status(line);
    if (flagged) return "flagged for a person";
    return latest ? this.describeEvent(latest) : "no reply yet";
  }
}

export { lineKey };
