import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ApprovalSummary, DaySummary } from "./types.ts";

export function Mark() {
  return (
    <svg className="mark" viewBox="0 0 32 32" aria-hidden>
      <rect width="32" height="32" rx="7" />
      <path d="M6 11h20M9 11v11M23 11v11" />
    </svg>
  );
}

export const money = (n: number | null | undefined) =>
  n ? `$${n < 0.01 ? n.toFixed(4) : n.toFixed(3)}` : "$0";
export const num = (n: number | null | undefined) => (n ?? 0).toLocaleString("en-US");
export const shortDay = (iso: string) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
export const weekday = (iso: string) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
export const longDay = (iso: string) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });

/** Thirty mornings in a row. Height is how much the agent did that day. */
export function DayStrip({
  days,
  approvals,
  selected,
  onSelect,
}: {
  days: DaySummary[];
  approvals: ApprovalSummary[];
  selected: string;
  onSelect(day: string): void;
}) {
  const work = (d: DaySummary) => d.updates + d.flags + approvals.filter((a) => a.day === d.day).length;
  const max = Math.max(1, ...days.map(work));
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // On narrow screens the strip scrolls; keep the selected day in view without moving the page.
    const el = ref.current?.querySelector<HTMLElement>(`#day-${selected}`);
    const box = ref.current;
    if (el && box && box.scrollWidth > box.clientWidth) box.scrollLeft = el.offsetLeft - box.clientWidth / 2;
  }, [selected]);
  return (
    <div
      className="strip"
      ref={ref}
      role="listbox"
      aria-label="Business day"
      aria-activedescendant={`day-${selected}`}
    >
      {days.map((d, i) => {
        const newMonth = i === 0 || days[i - 1]!.day.slice(5, 7) !== d.day.slice(5, 7);
        const waiting = approvals.some((a) => a.day === d.day && a.status === "pending");
        const flags = d.flags > 0;
        return (
          <button
            key={d.day}
            id={`day-${d.day}`}
            role="option"
            aria-selected={d.day === selected}
            className={`day ${d.day === selected ? "on" : ""}`}
            onClick={() => onSelect(d.day)}
            title={`${longDay(d.day)}: ${d.updates} updates, ${d.flags} flags`}
          >
            <span className="bar" style={{ height: `${12 + (work(d) / max) * 28}px` }}>
              {flags && <i className="flag" aria-hidden />}
              {waiting && <i className="wait" aria-hidden />}
            </span>
            <span className="d">{shortDay(d.day).replace(/^\w+ /, "")}</span>
            <span className="m">{newMonth ? shortDay(d.day).split(" ")[0] : ""}</span>
          </button>
        );
      })}
    </div>
  );
}

export function Chip({
  tone = "plain",
  children,
}: {
  tone?: "plain" | "good" | "bad" | "warn" | "accent" | "muted";
  children: ReactNode;
}) {
  return <span className={`chip ${tone}`}>{children}</span>;
}

export function Stat({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="stat">
      <span className="label">{label}</span>
      <span className="value">{value}</span>
      {sub && <span className="sub">{sub}</span>}
    </div>
  );
}

export function Json({ value }: { value: unknown }) {
  const [all, setAll] = useState(false);
  const text = JSON.stringify(value, null, 2) ?? "null";
  const long = text.length > 1800;
  return (
    <div className="json">
      <pre>{long && !all ? `${text.slice(0, 1800)}\n…` : text}</pre>
      {long && (
        <button className="link" onClick={() => setAll(!all)}>
          {all ? "Show less" : `Show all ${num(text.length)} characters`}
        </button>
      )}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}
