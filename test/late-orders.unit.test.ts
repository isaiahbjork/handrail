import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  addBusinessDays,
  businessDaysBetween,
  parseCsv,
  SampleData,
  zonedInstant,
} from "../examples/late-orders/data.ts";
import { FIXTURES } from "../examples/late-orders/day.ts";
import { appendBeforeSignOff } from "../examples/late-orders/day.ts";
import { loadGolden } from "../examples/late-orders/eval.ts";
import { MaildirMailbox } from "../examples/late-orders/mail.ts";
import { dateProblems, quoteFound } from "../examples/late-orders/reader.ts";

describe("csv", () => {
  it("handles quotes, embedded commas and doubled quotes", () => {
    expect(parseCsv('a,b\n"x, y","say ""hi"""\n1,\n')).toEqual([
      { a: "x, y", b: 'say "hi"' },
      { a: "1", b: "" },
    ]);
  });
});

describe("business days", () => {
  it("skip weekends and Thanksgiving", () => {
    expect(addBusinessDays("2026-11-25", 1)).toBe("2026-11-27");
    expect(addBusinessDays("2026-10-23", 1)).toBe("2026-10-26");
    expect(addBusinessDays("2026-10-26", -1)).toBe("2026-10-23");
    expect(businessDaysBetween("2026-10-19", "2026-10-22")).toBe(3);
  });

  it("finds 07:00 in New York on both sides of the DST change", () => {
    expect(zonedInstant("2026-10-30", "07:00", "America/New_York").toISOString()).toBe(
      "2026-10-30T11:00:00.000Z",
    );
    expect(zonedInstant("2026-11-02", "07:00", "America/New_York").toISOString()).toBe(
      "2026-11-02T12:00:00.000Z",
    );
  });
});

describe("reader checks", () => {
  const body = "Hi Dana,\n\nPO 10437 line 1 (SHCS-M10X40-129) will ship\nWednesday 11/11.\n\nRita";

  it("accepts a quote with different line breaks, rejects one that is not in the email", () => {
    expect(quoteFound("PO 10437 line 1 (SHCS-M10X40-129) will ship Wednesday 11/11.", body)).toBe(true);
    expect(quoteFound("PO 10437 line 1 will ship 11/12.", body)).toBe(false);
    expect(quoteFound("ship", body)).toBe(false);
  });

  it("rejects dates that cannot be right for the email they came from", () => {
    expect(dateProblems({ kind: "date", ship_date: "2026-11-11" }, "2026-11-05")).toEqual([]);
    expect(dateProblems({ kind: "date", ship_date: "2026-11-01" }, "2026-11-05")[0]).toMatch(
      /before the email/,
    );
    expect(dateProblems({ kind: "date", ship_date: "2027-11-05" }, "2026-11-05")[0]).toMatch(/180 days/);
    expect(dateProblems({ kind: "shipped", ship_date: "2026-11-09" }, "2026-11-05")[0]).toMatch(
      /cannot be after/,
    );
    expect(
      dateProblems({ kind: "window", window_start: "2026-11-13", window_end: "2026-11-09" }, "2026-11-05")[0],
    ).toMatch(/after window_end/);
    expect(dateProblems({ kind: "date", ship_date: "11/11" }, "2026-11-05")[0]).toMatch(/YYYY-MM-DD/);
  });
});

describe("approver edits", () => {
  it("go in before the sign-off", () => {
    expect(appendBeforeSignOff("Hi,\n\nDates please.\n\nThanks,\nDana", "Tracking too.")).toBe(
      "Hi,\n\nDates please.\n\nTracking too.\n\nThanks,\nDana",
    );
  });
});

describe("sample data integrity", () => {
  const data = new SampleData(FIXTURES);
  const golden = loadGolden();

  it("has 30 business days of late-line exports derived from the order history", () => {
    const days = data.days();
    expect(days).toHaveLength(30);
    for (const day of days) {
      const expected = data.orders
        .filter(
          (o) =>
            o.promised < day && (!o.received || o.received >= day) && (!o.cancelled || o.cancelled >= day),
        )
        .map((o) => `${o.po}/${o.line}`)
        .sort();
      expect(
        data
          .lateLines(day)
          .map((l) => `${l.po}/${l.line}`)
          .sort(),
      ).toEqual(expected);
    }
  });

  it("has a mailbox message for every golden reply, and every expected follow-up line is late that day", async () => {
    const inbox = await new MaildirMailbox(join(FIXTURES, "maildir")).list(new Date("2100-01-01"));
    const ids = new Set(inbox.map((m) => m.id));
    for (const r of golden.replies) expect(ids.has(r.message), r.message).toBe(true);
    for (const f of golden.followups) {
      const late = new Set(data.lateLines(f.day).map((l) => `${l.po}/${l.line}`));
      for (const line of f.lines) expect(late.has(line), `${f.day} ${line}`).toBe(true);
    }
    expect(existsSync(join(FIXTURES, "maildir", "cur"))).toBe(true);
  });
});
