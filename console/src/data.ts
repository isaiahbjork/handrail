import type { Approval, DayFile, EvalReport, Manifest } from "./types.ts";

/** Reads the console data, from static files on GitHub Pages or from `late-orders serve`. */

const base = "./data";
const cache = new Map<string, Promise<unknown>>();

async function get<T>(path: string, fresh = false): Promise<T> {
  if (fresh) cache.delete(path);
  if (!cache.has(path)) {
    const token = serverToken();
    cache.set(
      path,
      fetch(`${base}/${path}`, token ? { headers: { authorization: `Bearer ${token}` } } : undefined).then(
        (r) => {
          if (!r.ok) throw new Error(`${path}: ${r.status} ${r.statusText}`);
          return r.json();
        },
      ),
    );
  }
  return cache.get(path) as Promise<T>;
}

/** After a decision, everything cached may be stale. */
export const invalidate = () => cache.clear();

export const loadManifest = (fresh = false) => get<Manifest>("manifest.json", fresh);
export const loadDay = (day: string, fresh = false) => get<DayFile>(`runs/${day}.json`, fresh);
export const loadEval = () => get<EvalReport>("eval.json");

/** The bearer token from `late-orders serve`, passed in the URL fragment so it never reaches a server log. */
let token: string | null | undefined;
export function serverToken(): string | null {
  if (token !== undefined) return token;
  const match = location.hash.match(/token=([\w-]+)/);
  try {
    if (match) sessionStorage.setItem("handrail-token", match[1]!);
    token = match?.[1] ?? sessionStorage.getItem("handrail-token");
  } catch {
    token = match?.[1] ?? null;
  }
  return token;
}

/** The approver's name, asked once per tab and written on every decision. */
export function approverName(): string {
  try {
    return sessionStorage.getItem("handrail-approver") ?? "";
  } catch {
    return "";
  }
}

export function setApproverName(name: string): void {
  try {
    sessionStorage.setItem("handrail-approver", name);
  } catch {
    // private mode: the name lives only in component state
  }
}

export interface DecisionRequest {
  action: "approve" | "reject";
  by: string;
  body?: string;
  note?: string;
}

export async function sendDecision(id: string, d: DecisionRequest, token: string): Promise<Approval> {
  const r = await fetch(`./api/approvals/${id}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({
      action: d.action,
      note: d.note,
      by: d.by,
      ...(d.body ? { input: { body: d.body } } : {}),
    }),
  });
  const json = (await r.json()) as Approval & { error?: string };
  if (!r.ok) throw new Error(json.error ?? `HTTP ${r.status}`);
  return json;
}
