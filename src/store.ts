// What jester keeps on disk about each repository, beside the shadow git repository:
//
//   rec/<repo>-<hash>/
//     meta.json        the repository, and every worktree seen
//     events.jsonl     one line per turn boundary: when, which agent, which worktree, the tree
//     lock/            held while a snapshot or a write is under way
//     index-<wt>       the git index of a worktree's last snapshot (src/shadow.ts)
//     off-<wt>         why a worktree is not recorded for an hour: too big, or too slow
//   rec/sessions/<session id>.json   the turn a running agent is in, between hook calls

import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { STATE_DIR } from "./config.ts";
import { privateDir, recDir, type Repo, type Worktree } from "./shadow.ts";

export type Kind = "open" | "start" | "end" | "close";

/** One moment worth remembering: a turn starting or ending, an agent opening or closing. */
export interface Ev {
  /** ms since the epoch. */
  t: number;
  kind: Kind;
  session: string;
  /** The worktree's root. */
  wt: string;
  /** The worktree's tree at that moment, in the shadow repository. */
  tree: string;
  /** hook: snapshotted as it happened. rebuilt: reconstructed later from the transcript. */
  src: "hook" | "rebuilt";
  /** Names the turn, on its start and end. */
  turn?: string;
  prompt?: string;
  transcript?: string;
  /** Rebuilt, and some file's content at this moment had to be guessed. */
  approx?: boolean;
  /** On an end: stop, interrupted, closed. On an open: startup, resume, clear. */
  why?: string;
}

export interface Meta {
  name: string;
  common: string;
  worktrees: Record<string, { key: string; name: string; main: boolean }>;
}

export function writeJson(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, path);
}

export function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/** Remember the worktree, so `jester` can list it later without asking git. */
export function noteWorktree(wt: Worktree): void {
  mkdirSync(wt.repo.dir, { recursive: true });
  const path = join(wt.repo.dir, "meta.json");
  const meta = readJson<Meta>(path, { name: wt.repo.name, common: wt.repo.common, worktrees: {} });
  const was = meta.worktrees[wt.root];
  if (was && was.name === wt.name) return;
  meta.worktrees[wt.root] = { key: wt.key, name: wt.name, main: wt.main };
  writeJson(path, meta);
}

/** Every repository jester has a record of. */
export function knownRepos(state = STATE_DIR): { repo: Repo; meta: Meta }[] {
  const dir = recDir(state);
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: { repo: Repo; meta: Meta }[] = [];
  for (const n of names) {
    const meta = readJson<Meta | null>(join(dir, n, "meta.json"), null);
    if (meta) out.push({ repo: { name: meta.name, common: meta.common, dir: join(dir, n), git: join(dir, n, "git") }, meta });
  }
  return out;
}

export function eventsPath(repo: Repo): string {
  return join(repo.dir, "events.jsonl");
}

/** Put a whole new list of events in place, at once. The caller holds the lock. */
export function writeLines(path: string, evs: Ev[]): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, evs.map((e) => JSON.stringify(e) + "\n").join(""));
  renameSync(tmp, path);
}

export function append(repo: Repo, evs: Ev[]): void {
  if (!evs.length) return;
  mkdirSync(repo.dir, { recursive: true });
  appendFileSync(eventsPath(repo), evs.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

const cache = new Map<string, { size: number; mtime: number; evs: Ev[] }>();

export function readEvents(repo: Repo): Ev[] {
  const path = eventsPath(repo);
  let st;
  try {
    st = statSync(path);
  } catch {
    return [];
  }
  const hit = cache.get(path);
  if (hit && hit.size === st.size && hit.mtime === st.mtimeMs) return hit.evs;
  const evs: Ev[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    try {
      evs.push(JSON.parse(line));
    } catch {
      /* a line being written */
    }
  }
  cache.set(path, { size: st.size, mtime: st.mtimeMs, evs });
  return evs;
}

/**
 * Run `fn` holding the repository's lock. Two agents can stop at the same moment, and each
 * hook takes a snapshot through the same index. A lock older than 30 s is taken as left
 * behind by a process that died.
 */
export function withLock<T>(repo: Repo, fn: () => T, waitMs = 5000): T | null {
  privateDir(dirname(dirname(repo.dir)));
  mkdirSync(repo.dir, { recursive: true });
  const lock = join(repo.dir, "lock");
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs > 30_000) rmSync(lock, { recursive: true, force: true });
      } catch {
        /* released meanwhile */
      }
      if (Date.now() > until) return null;
      Bun.sleepSync(15);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/** A running agent's open turn, kept between one hook call and the next. */
export interface SessionState {
  turn: string | null;
  prompt: string;
  t: number;
  /** Every worktree the turn has written in. The first is where the agent was started. */
  worktrees: string[];
  transcript?: string;
}

function sessionPath(session: string, state = STATE_DIR): string {
  return join(recDir(state), "sessions", `${session.replace(/[^A-Za-z0-9-]/g, "_")}.json`);
}

export function readSession(session: string, state = STATE_DIR): SessionState | null {
  return readJson<SessionState | null>(sessionPath(session, state), null);
}

export function writeSession(session: string, s: SessionState | null, state = STATE_DIR): void {
  const path = sessionPath(session, state);
  if (!s) {
    rmSync(path, { force: true });
    return;
  }
  privateDir(state);
  mkdirSync(join(recDir(state), "sessions"), { recursive: true });
  writeJson(path, s);
}
