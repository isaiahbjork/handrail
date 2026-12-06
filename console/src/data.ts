import type { Approval, DayFile, EvalReport, Manifest } from "./types.ts";

/** Reads the console data, from static files on GitHub Pages or from `late-orders serve`. */

const base = "./data";
const cache = new Map<string, Promise<unknown>>();

async function get<T>(path: string, fresh = false): Promise<T> {
  if (fresh) cache.delete(path);
  if (!cache.has(path)) {
    cache.set(
      path,
      fetch(`${base}/${path}`).then((r) => {
        if (!r.ok) throw new Error(`${path}: ${r.status} ${r.statusText}`);
        return r.json();
      }),
    );
  }
  return cache.get(path) as Promise<T>;
}

export const loadManifest = (fresh = false) => get<Manifest>("manifest.json", fresh);
export const loadDay = (day: string, fresh = false) => get<DayFile>(`runs/${day}.json`, fresh);
export const loadEval = () => get<EvalReport>("eval.json");

/** The bearer token from `late-orders serve`, passed in the URL fragment so it never reaches a server log. */
export function serverToken(): string | null {
  const match = location.hash.match(/token=([\w-]+)/);
  if (match) sessionStorage.setItem("handrail-token", match[1]!);
  try {
    return sessionStorage.getItem("handrail-token");
  } catch {
    return null;
  }
}

export interface DecisionRequest {
  action: "approve" | "reject";
  body?: string;
  note?: string;
}

export async function sendDecision(id: string, d: DecisionRequest, token: string): Promise<Approval> {
  const r = await fetch(`./api/approvals/${id}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: d.action, note: d.note, by: "console", ...(d.body ? { input: { body: d.body } } : {}) }),
  });
  const json = (await r.json()) as Approval & { error?: string };
  if (!r.ok) throw new Error(json.error ?? `HTTP ${r.status}`);
  return json;
}
