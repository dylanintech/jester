// What each running session is doing, as Rex shows it. Claude Code tells its terminal (the
// Program Status Protocol, OSC 7501) and Rex keeps the last report of every pane.

import { blocksOf, reports, type Report } from "./rex.ts";
import type { LiveSession } from "./session.ts";
import type { Palette } from "./theme.ts";

export type State = "working" | "blocked" | "done" | "error" | "idle";
export interface Status {
  state: State;
  /** What a blocked one waits for: permission, question or auth. */
  kind?: string;
}

/** Pure: a pane's status, or null when Claude Code has reported none there. */
export function statusIn(records: Report[]): Status | null {
  const its = records.filter((r) => r.effective_app === "claude-code");
  // The session's own report comes first. One of its workers may be the one that waits for you.
  const r = its.find((x) => x.state === "blocked") ?? its[0];
  if (!r) return null;
  if (r.state === "blocked") return { state: "blocked", kind: r.kind };
  return { state: r.state === "working" || r.state === "done" || r.state === "error" ? r.state : "idle" };
}

const WAITS: Record<string, string> = { permission: "needs permission", question: "has a question", auth: "needs a sign-in" };

/** Pure: how a status looks in the list. */
export function look(s: Status, p: Palette): { mark: string; word: string; color: string } {
  switch (s.state) {
    case "working":
      return { mark: "●", word: "working", color: p.green };
    case "blocked":
      return { mark: "●", word: WAITS[s.kind ?? ""] ?? "needs you", color: p.red };
    case "done":
      return { mark: "✓", word: "done", color: p.green };
    case "error":
      return { mark: "✕", word: "failed", color: p.red };
    case "idle":
      return { mark: "○", word: "idle", color: p.dim };
  }
}

export class Statuses {
  /** The pane of each process: it never changes, so it is asked once. */
  private panes = new Map<number, string | null>();

  /** The status of every running session. Where Rex has none, Claude Code's own note of it. */
  async of(live: Map<string, LiveSession>): Promise<Map<string, Status>> {
    // A background session runs in no pane, whatever it inherited from the one that started it.
    const pids = [...live.values()].filter((l) => !l.job).map((l) => l.pid);
    const fresh = pids.filter((pid) => !this.panes.has(pid));
    if (fresh.length) {
      const found = await blocksOf(fresh);
      for (const pid of fresh) this.panes.set(pid, found.get(pid) ?? null);
    }
    for (const pid of this.panes.keys()) if (!pids.includes(pid)) this.panes.delete(pid);
    const blocks = [...this.panes.values()].filter((b) => b !== null);
    // Two in one pane (one started the other): the report could be either's.
    const alone = blocks.filter((b) => blocks.indexOf(b) === blocks.lastIndexOf(b));
    const said = await reports(alone);
    return new Map(
      [...live].map(([id, l]) => {
        const block = l.job ? null : this.panes.get(l.pid);
        return [id, (block && statusIn(said.get(block) ?? [])) || { state: l.state }];
      }),
    );
  }
}
