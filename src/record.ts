// `jester rec`: what Claude Code runs at each turn boundary. It reads the hook's JSON on
// stdin, snapshots the worktree, and appends one event. It never fails the hook and never
// prints anything: a UserPromptSubmit hook's output would be added to the agent's context.
//
//   SessionStart       open    the agent opened (or resumed, or was cleared)
//   UserPromptSubmit   start   you sent a prompt: the turn's first snapshot
//   PreToolUse         start   the turn's first write in a worktree other than its own
//   Stop               end     the agent stopped: the turn's last snapshot, in every
//                              worktree the turn wrote in
//   SessionEnd         close   the agent closed. A turn left open ends here
//
// When you interrupt with Esc, Claude Code sends no Stop. That turn ends at the next prompt.

import { dirname } from "node:path";
import { STATE_DIR } from "./config.ts";
import { snapshot, worktreeOf, type Worktree } from "./shadow.ts";
import { append, noteWorktree, readSession, withLock, writeSession, type Ev } from "./store.ts";

export interface HookInput {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  hook_event_name?: string;
  prompt?: string;
  source?: string;
  reason?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
}

const WRITERS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/** Snapshot a worktree and record one event there. */
function mark(wt: Worktree, ev: Omit<Ev, "wt" | "tree">): boolean {
  return (
    withLock(wt.repo, () => {
      noteWorktree(wt);
      const tree = snapshot(wt);
      append(wt.repo, [{ ...ev, wt: wt.root, tree }]);
      return true;
    }) ?? false
  );
}

/** Record what a hook says happened. Returns what was recorded, for tests and `--verbose`. */
export function record(input: HookInput, now = Date.now(), state = STATE_DIR): string[] {
  const session = input.session_id;
  const event = input.hook_event_name;
  if (!session || !event) return [];
  const done: string[] = [];
  const here = input.cwd ? worktreeOf(input.cwd, state) : null;
  const st = readSession(session, state);
  const base = { session, src: "hook" as const, ...(input.transcript_path ? { transcript: input.transcript_path } : {}) };

  const endTurn = (why: string) => {
    if (!st?.turn) return;
    for (const root of st.worktrees) {
      const wt = worktreeOf(root, state);
      if (wt && mark(wt, { ...base, t: now, kind: "end", turn: st.turn, why })) done.push(`end ${wt.name} (${why})`);
    }
    st.turn = null;
    st.worktrees = [];
  };

  switch (event) {
    case "SessionStart": {
      // A compaction continues the same session. Nothing opens.
      if (!here || input.source === "compact") break;
      if (mark(here, { ...base, t: now, kind: "open", why: input.source ?? "startup" })) done.push(`open ${here.name}`);
      break;
    }
    case "UserPromptSubmit": {
      if (st?.turn) endTurn("interrupted");
      if (!here) {
        writeSession(session, null, state);
        break;
      }
      const turn = `h${now.toString(36)}`;
      const prompt = (input.prompt ?? "").slice(0, 4000);
      if (mark(here, { ...base, t: now, kind: "start", turn, prompt })) done.push(`start ${here.name}`);
      writeSession(session, { turn, prompt, t: now, worktrees: [here.root], transcript: input.transcript_path }, state);
      break;
    }
    case "PreToolUse": {
      if (!st?.turn || !WRITERS.has(input.tool_name ?? "")) break;
      const file = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
      if (typeof file !== "string" || !file.startsWith("/")) break;
      const wt = worktreeOf(dirname(file), state);
      if (!wt || st.worktrees.includes(wt.root)) break;
      if (mark(wt, { ...base, t: now, kind: "start", turn: st.turn, prompt: st.prompt })) done.push(`start ${wt.name} (joined)`);
      st.worktrees.push(wt.root);
      writeSession(session, st, state);
      break;
    }
    case "Stop": {
      if (st?.turn) {
        endTurn("stop");
        writeSession(session, st, state);
      }
      break;
    }
    case "SessionEnd": {
      if (st?.turn) endTurn("closed");
      if (here && mark(here, { ...base, t: now, kind: "close", why: input.reason ?? "" })) done.push(`close ${here.name}`);
      writeSession(session, null, state);
      break;
    }
  }
  return done;
}

/** The hook itself: stdin in, nothing out, exit 0 whatever happens. */
export async function runHook(verbose = false): Promise<number> {
  try {
    const text = await Bun.stdin.text();
    const input = JSON.parse(text) as HookInput;
    const done = record(input);
    if (input.hook_event_name === "SessionStart") (await import("./clean.ts")).cleanDaily();
    if (verbose) process.stderr.write(done.join("\n") + (done.length ? "\n" : ""));
  } catch (e) {
    if (verbose) process.stderr.write(`jester rec: ${(e as Error).message}\n`);
  }
  return 0;
}
