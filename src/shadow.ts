// jester's own git history of each worktree, kept beside your repository, never in it.
//
//   your repository                          ~/.local/state/jester/rec/<repo>-<hash>/
//   .git/objects  ◄──────── borrowed ──────── git/            a bare repo (objects/info/alternates)
//   .git/index    ─── copied once, to start ► index-<wt>      then jester's own
//                                             events.jsonl    one line per turn boundary
//
// A snapshot is `git add -A` into jester's index for that worktree, then `git write-tree`.
// Only files whose size or time changed are read again. Your index, your staging and your
// branches are never touched, and nothing is written inside your repository.
//
// It runs before each of your prompts, so it has LIMITS: a file too big is left out, and a
// folder too big or too slow is not recorded for an hour. Its diffs then come from the transcript.

import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { forbidden, loadConfig, neverPaths, STATE_DIR } from "./config.ts";

export interface Repo {
  /** The repository's folder name. */
  name: string;
  /** Its shared .git directory. */
  common: string;
  /** jester's folder for it. */
  dir: string;
  /** The shadow repository. */
  git: string;
}

export interface Worktree {
  root: string;
  gitDir: string;
  repo: Repo;
  /** Short and stable: names the worktree's index and cache files. */
  key: string;
  /** Its branch, or its folder when HEAD is detached. */
  name: string;
  branch: string | null;
  /** False for a linked worktree (git worktree add). */
  main: boolean;
}

export function shortHash(text: string, n = 10): string {
  return createHash("sha1").update(text).digest("hex").slice(0, n);
}

export function recDir(state = STATE_DIR): string {
  return join(state, "rec");
}

/** jester's folder. It holds copies of your code, so only you can open it. */
export function privateDir(state = STATE_DIR): void {
  mkdirSync(state, { recursive: true, mode: 0o700 });
  if (statSync(state).mode & 0o077) chmodSync(state, 0o700);
}

export const LIMITS = {
  /** Bytes. A new or changed file bigger than this is left out of the snapshot. */
  file: 10_000_000,
  /** New or changed files in one snapshot, and their bytes together. */
  files: 20_000,
  total: 250_000_000,
  /** How long a snapshot may take. The hook itself is given 10 s. */
  ms: 8000,
  /** How long a folder over the limits is left alone. */
  rest: 3_600_000,
};

export interface Ran {
  ok: boolean;
  /** Stopped because it took longer than it may. */
  late: boolean;
  out: string;
  err: string;
}

interface GitOptions {
  env?: Record<string, string>;
  stdin?: string;
  cwd?: string;
  ms?: number;
}

/** The environment without what would point git at another repository, as inside a git hook. */
function cleanEnv(): Record<string, string | undefined> {
  const { GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, GIT_OBJECT_DIRECTORY, GIT_ALTERNATE_OBJECT_DIRECTORIES, GIT_COMMON_DIR, GIT_NAMESPACE, GIT_PREFIX, ...env } = process.env;
  return env;
}

/** Git, never with your config's background work: no auto gc, no fsmonitor. */
export function git(args: string[], o: GitOptions = {}): Ran {
  try {
    const p = Bun.spawnSync(["git", "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "core.fsmonitor=false", ...args], {
      cwd: o.cwd,
      env: { ...cleanEnv(), GIT_OPTIONAL_LOCKS: "0", ...o.env },
      timeout: o.ms, // with SIGTERM, on which git takes its lock files away
      stdin: o.stdin === undefined ? "ignore" : Buffer.from(o.stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
    return { ok: p.exitCode === 0, late: p.exitedDueToTimeout ?? false, out: p.stdout.toString(), err: p.stderr.toString() };
  } catch (e) {
    return { ok: false, late: false, out: "", err: (e as Error).message };
  }
}

/** Git on the shadow repository. */
export function sgit(repo: Repo, args: string[], o: GitOptions = {}): Ran {
  return git(args, { ...o, env: { GIT_DIR: repo.git, ...o.env } });
}

function must(r: Ran, what: string): string {
  if (!r.ok) throw new Error(`git ${what}: ${(r.err || r.out).trim()}`);
  return r.out.trim();
}

const known = new Map<string, Worktree | null>();

/** The nearest folder at or above `path` that exists. */
function existing(path: string): string | null {
  let d = path;
  for (;;) {
    if (existsSync(d)) return d;
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
}

/** The repository jester keeps for a shared .git directory. */
export function repoFor(common: string, state = STATE_DIR): Repo {
  const top = basename(common) === ".git" ? dirname(common) : common;
  const name = basename(top).replace(/\.git$/, "") || "repo";
  const dir = join(recDir(state), `${name}-${shortHash(common, 8)}`);
  return { name, common, dir, git: join(dir, "git") };
}

/** The git worktree a path is in, or null. `path` may be a file, or not exist yet. */
export function worktreeOf(path: string, state = STATE_DIR): Worktree | null {
  const start = existing(path);
  if (!start) return null;
  const dir = statSync(start).isDirectory() ? start : dirname(start);
  const hit = known.get(dir);
  if (hit !== undefined) return hit;
  const r = git(["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"], { cwd: dir });
  let wt: Worktree | null = null;
  if (r.ok) {
    const [top, gitDir, commonRel] = r.out.trim().split("\n") as [string, string, string];
    if (top && gitDir && commonRel) {
      const common = realpathSync(commonRel.startsWith("/") ? commonRel : join(dir, commonRel));
      const root = realpathSync(top);
      const repo = repoFor(common, state);
      let branch: string | null = null;
      try {
        const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
        branch = head.startsWith("ref: refs/heads/") ? head.slice(16) : null;
      } catch {
        /* no HEAD */
      }
      const main = dirname(common) === root || common === join(root, ".git");
      wt = { root, gitDir, repo, key: shortHash(root, 10), name: branch ?? basename(root), branch, main };
    }
  }
  known.set(dir, wt);
  return wt;
}

/** For tests: forget the worktrees looked up so far. */
export function forgetWorktrees(): void {
  known.clear();
}

/** Make the shadow repository if it is not there yet. */
export function ensureShadow(repo: Repo): void {
  if (existsSync(join(repo.git, "HEAD"))) return;
  mkdirSync(repo.dir, { recursive: true });
  // Made to one side, so that one half made is never used.
  const made = `${repo.git}.new`;
  rmSync(made, { recursive: true, force: true });
  const format = git(["rev-parse", "--show-object-format"], { env: { GIT_DIR: repo.common } });
  must(git(["init", "-q", "--bare", ...(format.out.trim() === "sha256" ? ["--object-format=sha256"] : []), made]), "init");
  mkdirSync(join(made, "objects", "info"), { recursive: true });
  writeFileSync(join(made, "objects", "info", "alternates"), join(repo.common, "objects") + "\n");
  git(["config", "gc.auto", "0"], { env: { GIT_DIR: made } });
  git(["config", "core.logAllRefUpdates", "false"], { env: { GIT_DIR: made } });
  rmSync(repo.git, { recursive: true, force: true }); // it has no HEAD: nothing is in it
  renameSync(made, repo.git);
}

let never: string[] | null = null;

/** The folders jester must not read (config `never`), read once per process. */
export function neverRead(): string[] {
  if (!never) never = neverPaths(loadConfig());
  return never;
}

/** The folders changed: config was edited while this process runs. null reads them again. */
export function setNeverRead(paths: string[] | null): void {
  never = paths;
}

export function indexPath(wt: Worktree): string {
  return join(wt.repo.dir, `index-${wt.key}`);
}

const restPath = (repo: Repo, key: string) => join(repo.dir, `off-${key}`);

/** Why a worktree is not being recorded just now, or null. */
export function resting(wt: Worktree): string | null {
  try {
    const path = restPath(wt.repo, wt.key);
    return Date.now() - statSync(path).mtimeMs < LIMITS.rest ? readFileSync(path, "utf8") : null;
  } catch {
    return null;
  }
}

function rest(wt: Worktree, why: string): never {
  writeFileSync(restPath(wt.repo, wt.key), why);
  throw new Error(`${wt.root}: ${why}`);
}

/**
 * The worktree as it is now, as a tree in the shadow repository. The caller holds the
 * repository's lock (src/store.ts), because the index is shared with other snapshots.
 */
export function snapshot(wt: Worktree): string {
  const repo = wt.repo;
  // A worktree inside a folder jester must not read is not recorded at all.
  if (forbidden(wt.root, neverRead())) throw new Error(`${wt.root} is in a folder jester does not read`);
  // Folders inside it that jester must not read are left out of every snapshot.
  const inside = neverRead()
    .filter((n) => n.startsWith(wt.root + "/"))
    .map((n) => n.slice(wt.root.length + 1));
  const off = resting(wt);
  if (off) throw new Error(`${wt.root}: ${off}`);
  ensureShadow(repo);
  const index = indexPath(wt);
  // Left by a git that was killed. No git of jester's runs this long, and we hold the lock.
  const held = lstatSync(`${index}.lock`, { throwIfNoEntry: false });
  if (held && Date.now() - held.mtimeMs > 30_000) rmSync(`${index}.lock`, { force: true });
  // Start from your index, so the first snapshot reads only the files you have changed.
  if (!existsSync(index) && existsSync(join(wt.gitDir, "index"))) copyFileSync(join(wt.gitDir, "index"), index);
  const exclude = join(repo.common, "info", "exclude");
  mkdirSync(join(repo.git, "info"), { recursive: true });
  const own = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
  writeFileSync(join(repo.git, "info", "exclude"), own + (own.endsWith("\n") || !own ? "" : "\n") + inside.map((p) => `/${p}/\n`).join(""));
  const env = { GIT_WORK_TREE: wt.root, GIT_INDEX_FILE: index };
  const until = Date.now() + LIMITS.ms;
  const run = (args: string[], stdin?: string) => {
    const r = sgit(repo, args, { env, cwd: wt.root, stdin, ms: Math.max(1, until - Date.now()) });
    return r.late ? rest(wt, "git takes too long here") : r;
  };
  // Out of the index too, in case your own index tracks them: excluded files that are
  // tracked would still be read.
  if (inside.length) run(["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ...inside]);
  // What is new or changed, before any of it is copied.
  const look = () => run(["ls-files", "-z", "-o", "-m", "--exclude-standard"]);
  let changed = look();
  if (!changed.ok) {
    // A broken copy of the index: start it over.
    rmSync(index, { force: true });
    changed = look();
  }
  const paths = changed.out.split("\0").filter(Boolean);
  if (paths.length > LIMITS.files) rest(wt, `more than ${LIMITS.files} new or changed files that git does not ignore`);
  const big: string[] = [];
  let total = 0;
  for (const p of new Set(paths)) {
    const size = lstatSync(join(wt.root, p), { throwIfNoEntry: false })?.size ?? 0;
    if (size > LIMITS.file) big.push(p);
    else total += size;
  }
  if (total > LIMITS.total) rest(wt, `more than ${LIMITS.total / 1e6} MB of new or changed files that git does not ignore`);
  const only = big.length ? ["--pathspec-from-file=-", "--pathspec-file-nul"] : [];
  run(["add", "-A", "--ignore-errors", ...only], big.length ? [".", ...big.map((p) => `:(exclude,literal)${p}`)].join("\0") : undefined);
  // Something your own git has thrown away since is no reason not to record the rest.
  return must(run(["write-tree", "--missing-ok"]), "write-tree");
}
