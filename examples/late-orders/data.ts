import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Reads the distributor's exports: suppliers, the order history and the daily late-lines report. */

export interface Supplier {
  id: string;
  name: string;
  contact: string;
  email: string;
  country: string;
  timezone: string;
  date_style: string;
  transit_days: number;
}

export interface OrderLine {
  po: string;
  line: number;
  supplier_id: string;
  sku: string;
  description: string;
  qty: number;
  uom: string;
  ordered: string;
  promised: string;
  status: "open" | "received" | "cancelled";
  received: string;
  cancelled: string;
  customer: string;
  sales_order: string;
}

export interface LateLine {
  po: string;
  line: number;
  supplier_id: string;
  supplier: string;
  sku: string;
  description: string;
  qty_open: number;
  uom: string;
  promised: string;
  days_late: number;
  customer: string;
  sales_order: string;
}

export const lineKey = (l: { po: string; line: number }) => `${l.po}/${l.line}`;

/** RFC 4180: quoted fields, doubled quotes, commas and newlines inside quotes. */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length) rows.push([...row, field]);
  const [header, ...body] = rows.filter((r) => r.length > 1 || r[0] !== "");
  if (!header) return [];
  return body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])));
}

const num = (s: string | undefined) => Number(s ?? "0");

export class SampleData {
  readonly dir: string;
  readonly suppliers: Supplier[];
  readonly orders: OrderLine[];

  constructor(dir: string) {
    if (!existsSync(join(dir, "suppliers.csv")))
      throw new Error(`No suppliers.csv in ${dir}. Is this the fixtures folder?`);
    this.dir = dir;
    this.suppliers = this.csv("suppliers.csv").map((r) => ({
      ...(r as unknown as Supplier),
      transit_days: num(r.transit_days),
    }));
    this.orders = this.csv("orders.csv").map((r) => ({
      ...(r as unknown as OrderLine),
      line: num(r.line),
      qty: num(r.qty),
    }));
  }

  private csv(file: string): Record<string, string>[] {
    return parseCsv(readFileSync(join(this.dir, file), "utf8"));
  }

  /** Business days that have a late-lines export, in order. */
  days(): string[] {
    return readdirSync(join(this.dir, "late-lines"))
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.csv$/.test(f))
      .map((f) => f.slice(0, 10))
      .sort();
  }

  lateLines(day: string): LateLine[] {
    const file = join("late-lines", `${day}.csv`);
    if (!existsSync(join(this.dir, file)))
      throw new Error(
        `No late-lines export for ${day}. Days available: ${this.days()[0]} to ${this.days().at(-1)}.`,
      );
    return this.csv(file).map((r) => ({
      ...(r as unknown as LateLine),
      line: num(r.line),
      qty_open: num(r.qty_open),
      days_late: num(r.days_late),
    }));
  }

  supplier(id: string): Supplier {
    const s = this.suppliers.find((x) => x.id === id);
    if (!s) throw new Error(`Unknown supplier ${id}.`);
    return s;
  }

  /** Matches a bare sender address to a supplier by its exact email domain. */
  supplierFor(address: string): Supplier | null {
    const domain = address.toLowerCase().split("@")[1];
    if (!domain) return null;
    return this.suppliers.find((s) => s.email.toLowerCase().split("@")[1] === domain) ?? null;
  }
}

// ---------------------------------------------------------------- business days
/** The distributor's calendar: weekdays, minus the holidays it closes for. */
export const HOLIDAYS = new Set(["2026-11-26", "2026-12-25", "2027-01-01"]);

const toDate = (iso: string) => new Date(`${iso}T00:00:00Z`);
const toIso = (d: Date) => d.toISOString().slice(0, 10);

export function isBusinessDay(iso: string): boolean {
  const dow = toDate(iso).getUTCDay();
  return dow !== 0 && dow !== 6 && !HOLIDAYS.has(iso);
}

export function addBusinessDays(iso: string, n: number): string {
  const d = toDate(iso);
  const step = n >= 0 ? 1 : -1;
  for (let left = Math.abs(n); left > 0;) {
    d.setUTCDate(d.getUTCDate() + step);
    if (isBusinessDay(toIso(d))) left--;
  }
  return toIso(d);
}

/** Business days in (a, b]. */
export function businessDaysBetween(a: string, b: string): number {
  let n = 0;
  const d = toDate(a);
  while (toIso(d) < b) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (isBusinessDay(toIso(d))) n++;
  }
  return n;
}

/** The instant a wall-clock time happens in a time zone, e.g. 07:00 in America/New_York. */
export function zonedInstant(day: string, hhmm: string, timeZone: string): Date {
  const guess = new Date(`${day}T${hhmm}:00Z`);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(guess);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  const asIfUtc = Date.parse(
    `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:00Z`,
  );
  return new Date(guess.getTime() - (asIfUtc - guess.getTime()));
}
