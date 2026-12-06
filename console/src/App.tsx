import { useCallback, useEffect, useMemo, useState } from "react";
import { invalidate, loadManifest, serverToken } from "./data.ts";
import type { Manifest } from "./types.ts";
import { Approvals, type LocalDecision } from "./views/Approvals.tsx";
import { Evals } from "./views/Evals.tsx";
import { Report } from "./views/Report.tsx";
import { Timeline } from "./views/Timeline.tsx";
import { DayStrip, Mark } from "./ui.tsx";

type Tab = "approvals" | "timeline" | "report" | "evals";
const TABS: Array<{ id: Tab; label: string }> = [
  { id: "approvals", label: "Approvals" },
  { id: "timeline", label: "Run timeline" },
  { id: "report", label: "Morning report" },
  { id: "evals", label: "Evals" },
];

function readRoute(): { tab: Tab; day?: string } {
  const [tab, day] = location.hash.replace(/^#\/?/, "").split(/[/?&]/);
  return {
    tab: (TABS.some((t) => t.id === tab) ? tab : "approvals") as Tab,
    day: day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : undefined,
  };
}

export function App() {
  const [token] = useState(serverToken);
  const [manifest, setManifest] = useState<Manifest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [route, setRoute] = useState(readRoute);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    loadManifest(version > 0)
      .then(setManifest)
      .catch((e: Error) => setError(e.message));
  }, [version]);

  useEffect(() => {
    const onHash = () => setRoute(readRoute());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const day = route.day ?? manifest?.days.at(-1)?.day;
  const go = useCallback(
    (tab: Tab, d = day) => {
      location.hash = tab === "evals" || !d ? `/${tab}` : `/${tab}/${d}`;
    },
    [day],
  );
  const [local, setLocal] = useState<Record<string, LocalDecision>>({});
  const waiting = useMemo(
    () => manifest?.approvals.filter((a) => a.status === "pending" && !local[a.id]).length ?? 0,
    [manifest, local],
  );

  if (error) return <main className="fatal">Could not load the console data: {error}</main>;
  if (!manifest || !day) return <main className="fatal" aria-busy="true" />;
  const live = manifest.live && !!token;

  return (
    <div className="shell">
      <header className="top">
        <a className="brand" href="#/approvals" aria-label="handrail console">
          <Mark />
          <span className="word">handrail</span>
          <span className="slash">/</span>
          <span className="agent">{manifest.agent}</span>
        </a>
        <p className={`source ${manifest.source}`} title={manifest.label}>
          <span className="dot" aria-hidden />
          {manifest.label}
        </p>
      </header>

      <nav className="tabs" aria-label="Views">
        {TABS.map((t) => (
          <button
            key={t.id}
            className={route.tab === t.id ? "on" : ""}
            aria-current={route.tab === t.id ? "page" : undefined}
            onClick={() => go(t.id)}
          >
            {t.label}
            {t.id === "approvals" && waiting > 0 && <span className="count">{waiting}</span>}
          </button>
        ))}
      </nav>

      {route.tab !== "evals" && (
        <DayStrip
          days={manifest.days}
          approvals={manifest.approvals}
          selected={day}
          onSelect={(d) => go(route.tab, d)}
        />
      )}

      <main className="view">
        {route.tab === "approvals" && (
          <Approvals
            manifest={manifest}
            day={day}
            live={live}
            token={token}
            onChanged={() => (invalidate(), setVersion((v) => v + 1))}
            onOpenDay={(d) => go("approvals", d)}
            local={local}
            onLocal={(id, d) => setLocal((m) => ({ ...m, [id]: d }))}
          />
        )}
        {route.tab === "timeline" && <Timeline day={day} key={`t${day}${version}`} />}
        {route.tab === "report" && <Report day={day} key={`r${day}${version}`} />}
        {route.tab === "evals" && <Evals />}
      </main>

      <footer className="foot">
        <p>
          Sample data: six weeks of an industrial distributor's late purchase-order lines and supplier
          replies. Company names use reserved <code>.example</code> domains.
          {manifest.source === "test-model" &&
            " This copy was produced by the test model, a deterministic rules-based stand-in for Claude, so tokens and cost read zero."}
          {manifest.source === "recorded" &&
            " This copy replays a month recorded with Claude (claude-sonnet-5-5 as the agent, claude-haiku-5-5 reading replies). Its approvals were decided by operator.yaml, except the last morning's, which wait for you."}
        </p>
        <a href="https://github.com/isaiahbjork/handrail">github.com/isaiahbjork/handrail</a>
      </footer>
    </div>
  );
}
