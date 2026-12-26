// One Claude Code session, as turns, and each turn as the files it changed.
//
//   transcript ──► turns      your prompt, up to your next one
//                    │
//                    ├─ recorded by the hook?  its two snapshots, compared (exact, shell included)
//                    └─ not?                   the edits in the transcript, replayed
//                    ▼
//                  Change[]   a file, before and after
//
// All turns together is the same thing once more: each file as it was before the first turn
// that touched it, and as the last turn that touched it left it.

import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { CLAUDE_DIR, forbidden, loadConfig, neverPaths, STATE_DIR, type Config } from "./config.ts";
import { solveFile, type Content, type Hunk, type Write } from "./history.ts";
import { git, snapshot, worktreeOf, type Repo } from "./shadow.ts";
import { knownRepos, readEvents, withLock, type Ev } from "./store.ts";

type Json = Record<string, any>;

export interface Turn {
  /** The prompt's record id, which is also its row's id in Claude Code. */
  id: string;
  ts: number;
  prompt: string;
  writes: Write[];
}

/** A file's text, or where to find it in a snapshot. null: no file. */
export type Side = { text: string } | { repo: Repo; blob: string } | null;

export interface Change {
  /** Absolute. */
  path: string;
  before: Side;
  after: Side;
}

// ─── the transcript ───────────────────────────────────────────────────────────────────────

const WRITERS = new Set(["Edit", "Write", "MultiEdit"]);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** What you typed, when this record is a prompt of yours. null for everything else. */
export function promptOf(d: Json): string | null {
  if (d.type !== "user" || d.isSidechain || d.isMeta || d.isCompactSummary) return null;
  if (d.origin?.kind && d.origin.kind !== "human") return null;
  const content = d.message?.content;
  let text = "";
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    if (content.some((c) => c.type === "tool_result")) return null;
    text = content.map((c) => (c.type === "text" ? str(c.text) : c.type === "image" ? "[image]" : "")).join("\n");
  }
  text = text.trim();
  // A command that starts a turn (a skill): "/name args".
  const name = text.match(/^<command-message>[\s\S]*?<command-name>(.*?)<\/command-name>/);
  if (name) return `${name[1]} ${text.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1] ?? ""}`.trim();
  if (!text || /^(<(command-name|local-command|system-reminder|task-notification|agent-message|teammate-message|bash-)|\[Request interrupted|Another Claude session sent|This session is being continued)/.test(text)) return null;
  return text;
}

/** The write a tool result records, given the call that asked for it. */
export function writeOf(tool: string, input: Json, r: Json, ts: number, moved: Config["moved"] = []): Write | null {
  let file = str(r.filePath) || str(input.file_path);
  if (!file) return null;
  for (const m of moved)
    if (file === m.from || file.startsWith(m.from + "/")) {
      file = m.to + file.slice(m.from.length);
      break;
    }
  const hunks: Hunk[] = (Array.isArray(r.structuredPatch) ? r.structuredPatch : []).filter((h: Json) => Array.isArray(h.lines));
  const original: Content = [r.originalFile, r.originalFileContents].find((x) => typeof x === "string");
  if (tool === "Write") {
    const created = r.type === "create";
    return { ts, file, created, original: created ? null : original, content: typeof r.content === "string" ? r.content : str(input.content), hunks };
  }
  const list: Json[] = tool === "MultiEdit" ? (r.edits ?? input.edits ?? []) : [{ old_string: r.oldString ?? input.old_string, new_string: r.newString ?? input.new_string, replace_all: r.replaceAll ?? input.replace_all }];
  return { ts, file, created: false, original, edits: list.map((e) => ({ old: str(e.old_string), new: str(e.new_string), all: Boolean(e.replace_all) })), hunks };
}

const CHUNK = 4_000_000;

/** Lines appended to a file since the last look, a few MB at a time: transcripts get large. */
class Tail {
  private at = 0;
  private rest: Buffer = Buffer.alloc(0);
  constructor(readonly path: string) {}
  *lines(): Generator<string> {
    let fd: number;
    try {
      if (statSync(this.path).size <= this.at) return;
      fd = openSync(this.path, "r");
    } catch {
      return; // gone
    }
    try {
      const parts = [this.rest]; // of a line longer than a chunk
      const buf = Buffer.alloc(CHUNK);
      for (let n: number; (n = readSync(fd, buf, 0, CHUNK, this.at)) > 0; ) {
        this.at += n;
        const end = buf.subarray(0, n).lastIndexOf(10);
        if (end >= 0) {
          const text = Buffer.concat([...parts.splice(0), buf.subarray(0, end)]).toString("utf8");
          for (let from = 0, nl = 0; nl >= 0; from = nl + 1) {
            nl = text.indexOf("\n", from);
            yield text.slice(from, nl < 0 ? undefined : nl);
          }
        }
        parts.push(Buffer.from(buf.subarray(end + 1, n)));
      }
      this.rest = Buffer.concat(parts);
    } finally {
      closeSync(fd);
    }
  }
}

/** A session's transcript and its subagents', read as they grow. */
export class Transcript {
  turns: Turn[] = [];
  cwd = "";
  /** Every write, in time order, subagents' included. */
  writes: Write[] = [];
  /** Which turn a row of Claude Code's transcript belongs to: by record or tool call id. */
  private rows = new Map<string, { turn: number; n: number }>();
  private uses = new Map<string, { tool: string; input: Json }>();
  private tails = new Map<string, Tail>();

  constructor(
    readonly path: string,
    private moved: Config["moved"] = [],
    /** Only which files were written and when, not what was in them. */
    private slim = false,
  ) {}

  /** Read what is new. True when anything was. */
  update(): boolean {
    let any = this.read(this.path, true);
    const subs = join(this.path.replace(/\.jsonl$/, ""), "subagents");
    if (existsSync(subs)) for (const f of readdirSync(subs)) if (f.endsWith(".jsonl")) any = this.read(join(subs, f), false) || any;
    if (any) this.assign();
    return any;
  }

  /** Where the last compaction was. Resumed, a session starts there: what came before has no rows. */
  private cut = 0;

  /** The first prompt after the last compaction, when `row` came before it. */
  afterCut(row: string): string {
    if ((this.placeOf(row)?.n ?? this.cut) >= this.cut) return "";
    return this.turns.find((t) => (this.placeOf(t.id)?.n ?? 0) >= this.cut)?.id ?? "";
  }

  /** The turn a row belongs to, or -1. */
  turnOfRow(row: string): number {
    return this.placeOf(row)?.turn ?? -1;
  }

  /** Its turn, and how far down the transcript it is. */
  placeOf(row: string): { turn: number; n: number } | null {
    return this.rows.get(row.replace(/^(collapsed|result)-/, "")) ?? null;
  }

  private read(path: string, main: boolean): boolean {
    let tail = this.tails.get(path);
    if (!tail) this.tails.set(path, (tail = new Tail(path)));
    let any = false;
    for (const line of tail.lines()) {
      any = true;
      if (line[0] !== "{") continue;
      let d: Json;
      try {
        d = JSON.parse(line);
      } catch {
        continue;
      }
      const ts = Date.parse(str(d.timestamp));
      if (Number.isNaN(ts)) continue;
      const content = d.message?.content;
      if (main) {
        this.cwd ||= str(d.cwd);
        const prompt = promptOf(d);
        if (prompt !== null) this.turns.push({ id: str(d.uuid), ts, prompt, writes: [] });
        const at = this.turns.length - 1;
        if (d.subtype === "compact_boundary") this.cut = this.rows.size;
        if (d.uuid) this.rows.set(d.uuid, { turn: at, n: this.rows.size });
        if (Array.isArray(content)) for (const c of content) if (c.type === "tool_use") this.rows.set(c.id, { turn: at, n: this.rows.size });
      }
      if (!Array.isArray(content)) continue;
      if (d.type === "assistant") {
        for (const c of content) if (c.type === "tool_use" && WRITERS.has(c.name)) this.uses.set(c.id, { tool: c.name, input: c.input ?? {} });
      } else if (d.type === "user" && d.toolUseResult && typeof d.toolUseResult === "object") {
        const c = content.find((x: Json) => x.type === "tool_result");
        const use = c && !c.is_error ? this.uses.get(c.tool_use_id) : undefined;
        const w = use && writeOf(use.tool, use.input, d.toolUseResult, ts, this.moved);
        if (use) this.uses.delete(c.tool_use_id);
        if (w) this.writes.push(this.slim ? { ts: w.ts, file: w.file, created: w.created, original: undefined, hunks: [] } : w);
      }
    }
    return any;
  }

  /** Each write belongs to the turn it happened in. */
  private assign(): void {
    this.writes.sort((a, b) => a.ts - b.ts);
    for (const t of this.turns) t.writes = [];
    for (const w of this.writes) this.turns[Math.max(0, turnAt(this.turns, w.ts))]?.writes.push(w);
  }
}

/** The last turn that had started by `ts`, or -1. */
function turnAt(turns: Turn[], ts: number): number {
  let at = -1;
  for (let i = 0; i < turns.length && (turns[i] as Turn).ts <= ts; i++) at = i;
  return at;
}

export function findTranscript(session: string, dir = CLAUDE_DIR): string | null {
  const projects = join(dir, "projects");
  if (existsSync(projects))
    for (const d of readdirSync(projects)) {
      const p = join(projects, d, `${session}.jsonl`);
      if (existsSync(p)) return p;
    }
  return null;
}

export interface LiveSession {
  pid: number;
  /** What Claude Code notes of it for other programs. Rex knows more: see status.ts. */
  state: "working" | "blocked" | "idle";
  /** Set when it runs in the background: what `claude attach` takes. */
  job: string | null;
}

/** The sessions running now, by id, from the file Claude Code keeps for each process. */
export function liveSessions(dir = CLAUDE_DIR): Map<string, LiveSession> {
  const out = new Map<string, LiveSession>();
  const at = join(dir, "sessions");
  if (!existsSync(at)) return out;
  for (const n of readdirSync(at)) {
    if (!/^\d+\.json$/.test(n)) continue;
    try {
      const s = JSON.parse(readFileSync(join(at, n), "utf8"));
      const pid = parseInt(n);
      process.kill(pid, 0); // throws when it is gone
      out.set(s.sessionId, { pid, state: s.status === "busy" ? "working" : s.status === "waiting" ? "blocked" : "idle", job: s.kind === "bg" ? (s.jobId ?? s.sessionId.slice(0, 8)) : null });
    } catch {
      /* over, or being written */
    }
  }
  return out;
}

/** The session a Claude Code process is in now: /clear and /resume change it. */
export function sessionOf(pid: number, dir = CLAUDE_DIR): string | null {
  try {
    return JSON.parse(readFileSync(join(dir, "sessions", `${pid}.json`), "utf8")).sessionId ?? null;
  } catch {
    return null;
  }
}

// ─── what a turn changed ──────────────────────────────────────────────────────────────────

interface Span {
  repo: Repo;
  root: string;
  from: Ev;
  /** null: it is still going. */
  to: Ev | null;
}

const flat = (s: string) => s.slice(0, 1000).replace(/\s+/g, " ").trim().slice(0, 200);

/** Pure: which recorded turn is which prompt. The hook runs a moment before or after it. */
export function matchTurn(turns: Turn[], start: { t: number; prompt?: string }): number {
  const want = flat(start.prompt ?? "");
  // Around then: a session can have thousands of turns, and this is asked for each.
  let best = -1;
  turns.forEach((t, i) => {
    const off = Math.abs(t.ts - start.t);
    if (want && off < 60_000 && flat(t.prompt) === want && (best < 0 || off < Math.abs((turns[best] as Turn).ts - start.t))) best = i;
  });
  // Not a prompt of yours (a background task reporting in): part of the turn it came in.
  return best >= 0 ? best : turnAt(turns, start.t + 2000);
}

/** The recorded spans of each turn: one per worktree it worked in. */
export function spansOf(turns: Turn[], session: string, live: boolean, state = STATE_DIR): Map<number, Span[]> {
  const out = new Map<number, Span[]>();
  for (const { repo } of knownRepos(state)) {
    const evs = readEvents(repo).filter((e) => e.session === session && e.src === "hook");
    for (const s of evs) {
      if (s.kind !== "start") continue;
      const later = evs.filter((e) => e.wt === s.wt && e.t >= s.t && e !== s);
      // No end of its own: it ended by the next thing this session did.
      const to = later.find((e) => e.kind === "end" && e.turn === s.turn) ?? later.find((e) => e.kind !== "end") ?? null;
      if (!to && !live) continue;
      const i = matchTurn(turns, s);
      if (i < 0) continue;
      const list = out.get(i) ?? [];
      out.set(i, list);
      const same = list.find((x) => x.root === s.wt);
      if (!same) list.push({ repo, root: s.wt, from: s, to });
      else {
        if (s.t < same.from.t) same.from = s;
        if (!to || (same.to && to.t > same.to.t)) same.to = to;
      }
    }
  }
  return out;
}

/** Pure: read `git diff-tree -r -z`. */
export function parseRaw(out: string): { path: string; before: string | null; after: string | null }[] {
  const parts = out.split("\0");
  const list: { path: string; before: string | null; after: string | null }[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const m = (parts[i] as string).match(/^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) \w/);
    if (!m) break;
    // 160000 is a nested repository, which has no text of its own.
    if (m[1] === "160000" || m[2] === "160000") continue;
    const id = (s: string) => (/^0+$/.test(s) ? null : s);
    list.push({ path: parts[i + 1] as string, before: id(m[3] as string), after: id(m[4] as string) });
  }
  return list;
}

const trees = new Map<string, ReturnType<typeof parseRaw>>();

function compare(repo: Repo, a: string, b: string): ReturnType<typeof parseRaw> {
  if (a === b) return [];
  const key = `${a} ${b}`;
  let hit = trees.get(key);
  if (!hit) {
    const r = git(["diff-tree", "-r", "-z", "--no-renames", a, b], { env: { GIT_DIR: repo.git } });
    trees.set(key, (hit = r.ok ? parseRaw(r.out) : []));
    // A running turn adds one each time it is looked at.
    if (trees.size > 2000) trees.delete(trees.keys().next().value as string);
  }
  return hit;
}

/** A file whose text is not known: just the lines the edits touched. */
function fromHunks(ws: Write[]): [string, string] {
  const side = (drop: string) => ws.flatMap((w) => w.hunks.flatMap((h) => h.lines.filter((l) => l[0] !== drop && l[0] !== "\\").map((l) => l.slice(1)))).join("\n") + "\n";
  return [side("+"), side("-")];
}

const side = (c: Content): Side => (typeof c === "string" ? { text: c } : null);

export function sameSide(a: Side, b: Side): boolean {
  if (!a || !b) return a === b;
  if ("blob" in a) return "blob" in b && a.blob === b.blob;
  return "text" in b && a.text === b.text;
}

export class Session {
  readonly transcript: Transcript;
  private never: string[];
  private others = new Map<string, Transcript>();
  private solved: { n: number; byFile: Map<string, ReturnType<typeof solveFile>> } | null = null;

  constructor(
    readonly id: string,
    path: string,
    cfg: Pick<Config, "never" | "moved"> = loadConfig(),
    private state = STATE_DIR,
  ) {
    this.transcript = new Transcript(path, cfg.moved);
    this.moved = cfg.moved;
    this.never = neverPaths(cfg);
    this.transcript.update();
  }
  private moved: Config["moved"];

  get turns(): Turn[] {
    return this.transcript.turns;
  }

  /** What every turn changed, in order. */
  changes(): Change[][] {
    const live = liveSessions().has(this.id);
    const spans = spansOf(this.turns, this.id, live, this.state);
    return this.turns.map((t, i) => this.turnChanges(t, spans.get(i) ?? []));
  }

  private turnChanges(turn: Turn, spans: Span[]): Change[] {
    const out = new Map<string, Change>();
    const mine = new Set(turn.writes.map((w) => w.file));
    for (const s of spans) {
      const to = s.to?.tree ?? this.now(s.root);
      if (!to) continue;
      const theirs = this.othersWrote(s, mine);
      for (const f of compare(s.repo, s.from.tree, to)) {
        const path = join(s.root, f.path);
        if (theirs.has(path) || forbidden(path, this.never)) continue;
        const at = (blob: string | null): Side => (blob ? { repo: s.repo, blob } : null);
        out.set(path, { path, before: at(f.before), after: at(f.after) });
      }
    }
    // What the snapshots do not hold: files git ignores, files outside any repository, and
    // every turn from before the hooks.
    for (const path of mine) {
      if (out.has(path) || forbidden(path, this.never)) continue;
      const c = this.replay(path, turn);
      if (c && !sameSide(c.before, c.after)) out.set(path, c);
    }
    return [...out.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  /** A file before and after a turn, from the transcript's edits. */
  private replay(path: string, turn: Turn): Change | null {
    const all = this.transcript.writes;
    if (this.solved?.n !== all.length) {
      this.solved = { n: all.length, byFile: new Map() };
    }
    let s = this.solved.byFile.get(path);
    if (!s) {
      let now: Content;
      try {
        now = existsSync(path) ? readFileSync(path, "utf8") : null;
      } catch {
        now = undefined;
      }
      this.solved.byFile.set(path, (s = solveFile(all.filter((w) => w.file === path), now)));
    }
    const here = s.filter((x) => turn.writes.includes(x.w));
    const first = here[0];
    const last = here[here.length - 1];
    if (!first || !last) return null;
    if (first.pre === undefined || last.post === undefined) {
      const [before, after] = fromHunks(here.map((x) => x.w));
      return { path, before: { text: before }, after: { text: after } };
    }
    return { path, before: side(first.pre), after: side(last.post) };
  }

  /** Files other sessions wrote in the same worktree at the same time, and this turn did not. */
  private othersWrote(s: Span, mine: Set<string>): Set<string> {
    const from = s.from.t;
    const to = s.to?.t ?? Date.now();
    const out = new Set<string>();
    const evs = readEvents(s.repo).filter((e) => e.wt === s.root && e.session !== this.id && e.transcript);
    const there = new Map<string, { path: string; first: number; last: number }>();
    for (const e of evs) {
      const x = there.get(e.session);
      if (x) x.last = Math.max(x.last, e.t);
      else there.set(e.session, { path: e.transcript as string, first: e.t, last: e.t });
    }
    const live = liveSessions();
    for (const [id, x] of there) {
      if (x.first > to || (x.last < from && !live.has(id))) continue;
      let t = this.others.get(id);
      if (!t) this.others.set(id, (t = new Transcript(x.path, this.moved, true)));
      t.update();
      for (const w of t.writes) if (w.ts >= from && w.ts <= to && !mine.has(w.file)) out.add(w.file);
    }
    return out;
  }

  /** The worktree as it is now. */
  private now(root: string): string | null {
    const wt = worktreeOf(root, this.state);
    if (!wt) return null;
    try {
      return withLock(wt.repo, () => snapshot(wt), 2000);
    } catch {
      return null;
    }
  }
}

/** Pure: several turns as one. */
export function integrate(turns: Change[][]): Change[] {
  const out = new Map<string, Change>();
  for (const t of turns)
    for (const c of t) {
      const was = out.get(c.path);
      out.set(c.path, was ? { ...was, after: c.after } : c);
    }
  return [...out.values()].filter((c) => !sameSide(c.before, c.after)).sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** Why a file's text is not there. */
export class NoText {
  constructor(readonly why: string) {}
}

/** Bigger files than this are not read, and no more than this of one diff. */
export const HUGE = 2_000_000;
const TOTAL = 60_000_000;
const MOST = 4000;

/** The text of each side, read from the snapshots in one go per repository. null: no file. */
export function readSides(sides: Side[]): (string | null | NoText)[] {
  const byRepo = new Map<string, Set<string>>();
  for (const s of sides) if (s && "blob" in s) byRepo.set(s.repo.git, (byRepo.get(s.repo.git) ?? new Set()).add(s.blob));
  const text = new Map<string, string | NoText>();
  const cat = (dir: string, how: string, blobs: string[]) => Bun.spawnSync(["git", "cat-file", how], { env: { ...process.env, GIT_DIR: dir }, stdin: Buffer.from(blobs.join("\n") + "\n"), stdout: "pipe", stderr: "ignore" }).stdout;
  let room = TOTAL;
  let count = 0;
  for (const [dir, blobs] of byRepo) {
    // How big each is, before any is read into memory.
    const want: string[] = [];
    for (const line of cat(dir, "--batch-check", [...blobs]).toString("utf8").split("\n")) {
      const [id, , size] = line.split(" ");
      if (!id || size === undefined) continue; // missing
      if (Number(size) > HUGE) text.set(id, new NoText("Too large to show"));
      else if (count >= MOST || Number(size) > room) text.set(id, new NoText("Not shown: this diff is too large"));
      else {
        want.push(id);
        room -= Number(size);
        count++;
      }
    }
    if (!want.length) continue;
    const out = cat(dir, "--batch", want);
    for (let at = 0; at < out.length; ) {
      const nl = out.indexOf(10, at);
      if (nl < 0) break;
      const [id, , size] = out.toString("utf8", at, nl).split(" ");
      at = nl + 1;
      if (size === undefined) continue; // missing
      text.set(id as string, out.toString("utf8", at, at + Number(size)));
      at += Number(size) + 1;
    }
  }
  return sides.map((s) => (!s ? null : "text" in s ? s.text : (text.get(s.blob) ?? new NoText("Git no longer has this version"))));
}
