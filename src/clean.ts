// What jester keeps does not grow for ever. Claude Code deletes a transcript 30 days after its
// session was last used (cleanupPeriodDays), and without it a recording cannot be shown.
//
//   events.jsonl ── a session's lines go when it is over 30 days old AND its transcript is gone
//        │
//        └─ the trees still named ──► refs/jester/keep ──► git gc packs those, drops the rest
//
// Once a day, in the background, from the SessionStart hook. Only files of jester's own are
// ever deleted: nothing in ~/.claude, and nothing in your repositories.

import { existsSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLAUDE_DIR, ROOT, STATE_DIR, tilde } from "./config.ts";
import { findTranscript } from "./session.ts";
import { LIMITS, privateDir, recDir, sgit, type Repo } from "./shadow.ts";
import { eventsPath, knownRepos, readEvents, withLock, writeLines, type Ev } from "./store.ts";

const DAY = 86_400_000;
const KEEP = 30 * DAY;

/** Pure: the events worth keeping: those of sessions that are recent or can still be opened. */
export function worthKeeping(evs: Ev[], now: number, hasTranscript: (session: string, path?: string) => boolean): Ev[] {
  const last = new Map<string, { t: number; path?: string }>();
  for (const e of evs) {
    const was = last.get(e.session);
    if (!was || e.t >= was.t) last.set(e.session, { t: e.t, path: e.transcript ?? was?.path });
  }
  const keep = new Set([...last].filter(([id, x]) => now - x.t < KEEP || hasTranscript(id, x.path)).map(([id]) => id));
  return evs.filter((e) => keep.has(e.session));
}

/** Pack what is still named and drop what is not. Objects under a day old always stay. */
function pack(repo: Repo): void {
  const roots = withLock(repo, () => {
    const trees = new Set(readEvents(repo).map((e) => e.tree));
    // The next snapshot starts from these.
    for (const f of readdirSync(repo.dir).filter((f) => /^index-\w+$/.test(f))) {
      const tree = sgit(repo, ["write-tree", "--missing-ok"], { env: { GIT_INDEX_FILE: join(repo.dir, f) } });
      if (tree.ok) trees.add(tree.out.trim());
    }
    return [...trees];
  });
  if (!roots) return;
  const keep = sgit(repo, ["mktree", "--missing"], { stdin: roots.map((t, i) => `040000 tree ${t}\t${i}\n`).join("") });
  // Without this ref gc would take everything for unused.
  if (!keep.ok || !sgit(repo, ["update-ref", "refs/jester/keep", keep.out.trim()]).ok) return;
  sgit(repo, ["gc", "--quiet", "--prune=1.day.ago"]);
}

/** Delete recordings that nothing can show any more. Returns how many events went. */
export function clean(now = Date.now(), state = STATE_DIR, claude = CLAUDE_DIR): number {
  // No transcripts at all is a folder that moved or is not mounted, not sessions that are gone.
  if (!existsSync(join(claude, "projects"))) return 0;
  let gone = 0;
  const has = (id: string, path?: string) => (path !== undefined && existsSync(path)) || findTranscript(id, claude) !== null;
  for (const { repo } of knownRepos(state)) {
    const left = withLock(repo, () => {
      const evs = readEvents(repo);
      const kept = worthKeeping(evs, now, has);
      gone += evs.length - kept.length;
      if (kept.length && kept.length < evs.length) writeLines(eventsPath(repo), kept);
      if (evs.length && !kept.length) rmSync(repo.dir, { recursive: true, force: true }); // the lock with it
      return kept.length;
    });
    if (left) pack(repo);
  }
  // Notes between hook calls, and between the pane and the mod, that a crash left behind.
  for (const [dir, age] of [[join(recDir(state), "sessions"), KEEP], [join(state, "view"), 7 * DAY]] as const) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      const at = statSync(join(dir, f), { throwIfNoEntry: false });
      if (at?.isFile() && now - at.mtimeMs > age) rmSync(join(dir, f), { force: true });
    }
  }
  return gone;
}

/** Clean in the background, when that was not done today. */
export function cleanDaily(state = STATE_DIR): void {
  const mark = join(state, "cleaned");
  const at = statSync(mark, { throwIfNoEntry: false });
  if (at && Date.now() - at.mtimeMs < DAY) return;
  privateDir(state);
  writeFileSync(mark, "");
  Bun.spawn([process.execPath, "--smol", "run", join(ROOT, "src/cli.ts"), "clean"], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
}

function sizeOf(path: string): number {
  const at = statSync(path, { throwIfNoEntry: false });
  if (!at?.isDirectory()) return at?.size ?? 0;
  return readdirSync(path).reduce((n, f) => n + sizeOf(join(path, f)), 0);
}

const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`.padStart(9);

/** `jester store`: what is kept, and what is not being recorded. */
export function store(state = STATE_DIR): string {
  const repos = knownRepos(state).map(({ repo, meta }) => {
    const evs = readEvents(repo);
    const off = readdirSync(repo.dir).some((f) => f.startsWith("off-") && Date.now() - statSync(join(repo.dir, f)).mtimeMs < LIMITS.rest);
    return { size: sizeOf(repo.dir), at: tilde(meta.common.replace(/\/\.git$/, "")), turns: evs.filter((e) => e.kind === "start").length, sessions: new Set(evs.map((e) => e.session)).size, off };
  });
  repos.sort((a, b) => b.size - a.size);
  const rows = repos.map((r) => `${mb(r.size)}  ${r.at}  ${r.turns} turns, ${r.sessions} sessions${r.off ? "  (too big or too slow: not being recorded)" : ""}`);
  return [`${mb(repos.reduce((n, r) => n + r.size, 0))}  ${tilde(recDir(state))}`, ...rows].join("\n");
}
