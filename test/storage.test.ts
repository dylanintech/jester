// What must never go wrong with the files jester keeps, and with those that are not its own.
import { describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clean } from "../src/clean.ts";
import { forbidden, loadConfig } from "../src/config.ts";
import { diff } from "../src/diff.ts";
import { writeSettings } from "../src/install.ts";
import { record } from "../src/record.ts";
import { NoText, readSides, Transcript } from "../src/session.ts";
import { git, indexPath, LIMITS, resting, sgit, snapshot, worktreeOf, type Worktree } from "../src/shadow.ts";
import { eventsPath, readEvents, withLock } from "../src/store.ts";
import { repo, temp } from "./helpers.ts";

const DAY = 86_400_000;
const names = (wt: Worktree, tree: string) => sgit(wt.repo, ["ls-tree", "-r", "--name-only", tree]).out.trim().split("\n");
const snap = (wt: Worktree) => withLock(wt.repo, () => snapshot(wt)) as string;
const setup = (name: string) => {
  const dir = repo(temp(name), { "a.txt": "a\n", "sub/b.txt": "b\n" });
  const state = temp(`${name}-state`);
  return { dir, state, wt: worktreeOf(dir, state) as Worktree };
};

describe("snapshots", () => {
  test("a file too big is left out, the rest is recorded", () => {
    const { dir, wt } = setup("big");
    writeFileSync(join(dir, "train [1].log"), "");
    truncateSync(join(dir, "train [1].log"), LIMITS.file + 1);
    writeFileSync(join(dir, "new.txt"), "new\n");
    expect(names(wt, snap(wt))).toEqual(["a.txt", "new.txt", "sub/b.txt"]);
  });

  test("a folder with too much in it is left alone for a while, and says why", () => {
    const { dir, wt } = setup("many");
    const was = LIMITS.files;
    try {
      LIMITS.files = 3;
      for (let i = 0; i < 5; i++) writeFileSync(join(dir, `n${i}`), "x");
      expect(() => snap(wt)).toThrow("more than 3 new");
      expect(resting(wt)).toContain("git does not ignore");
      LIMITS.files = was;
      expect(() => snap(wt)).toThrow(); // not looked at again yet
      const old = new Date(Date.now() - LIMITS.rest - 1000);
      utimesSync(join(wt.repo.dir, `off-${wt.key}`), old, old);
      expect(names(wt, snap(wt))).toHaveLength(7);
    } finally {
      LIMITS.files = was;
    }
  });

  test("what a killed git or a broken index leaves behind does not stop recording", () => {
    const { dir, wt } = setup("killed");
    snap(wt);
    const lock = `${indexPath(wt)}.lock`;
    writeFileSync(lock, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    writeFileSync(join(dir, "c.txt"), "c\n");
    expect(names(wt, snap(wt))).toEqual(["a.txt", "c.txt", "sub/b.txt"]);
    writeFileSync(indexPath(wt), "not an index");
    expect(names(wt, snap(wt))).toEqual(["a.txt", "c.txt", "sub/b.txt"]);
  });

  test("only you can read them, and GIT_DIR in the environment does not lead them astray", () => {
    const { state, wt } = setup("private");
    const other = repo(temp("other"), { "z.txt": "z\n" });
    process.env.GIT_DIR = join(other, ".git");
    process.env.GIT_INDEX_FILE = join(other, ".git/index");
    try {
      expect(names(wt, snap(wt))).toEqual(["a.txt", "sub/b.txt"]);
      expect(git(["rev-parse", "--show-toplevel"], { cwd: wt.root }).out.trim()).toBe(wt.root);
    } finally {
      delete process.env.GIT_DIR;
      delete process.env.GIT_INDEX_FILE;
    }
    expect(statSync(state).mode & 0o777).toBe(0o700);
  });

  test("your repository is not written to", () => {
    const { dir, wt } = setup("yours");
    const all = () => git(["count-objects", "-v"], { cwd: dir }).out + git(["for-each-ref"], { cwd: dir }).out + readFileSync(join(dir, ".git/index")).toString("hex") + readdirSync(join(dir, ".git")).join();
    const was = all();
    writeFileSync(join(dir, "c.txt"), "c\n");
    snap(wt);
    expect(all()).toBe(was);
  });
});

describe("text that is not there", () => {
  test("is said, not shown as an empty file", async () => {
    const { dir, wt } = setup("missing");
    writeFileSync(join(dir, "large.txt"), "x".repeat(2_100_000));
    const tree = snap(wt);
    const blob = sgit(wt.repo, ["rev-parse", `${tree}:large.txt`]).out.trim();
    const here = { repo: wt.repo, blob: sgit(wt.repo, ["rev-parse", `${tree}:a.txt`]).out.trim() };
    const [large, gone, fine] = readSides([{ repo: wt.repo, blob }, { repo: wt.repo, blob: "1".repeat(40) }, here]);
    expect([large, gone].map((x) => (x as NoText).why)).toEqual(["Too large to show", "Git no longer has this version"]);
    expect(fine).toBe("a\n");
    const [f] = await diff([{ path: "/a.txt", before: { repo: wt.repo, blob: "1".repeat(40) }, after: here }], "ansi");
    expect(f).toMatchObject({ status: "changed", note: "Git no longer has this version", added: 0 });
  });
});

describe("cleaning up", () => {
  test("takes only recordings that nothing can show, and what is left still works", () => {
    const { dir, state, wt } = setup("clean");
    const claude = temp("claude");
    mkdirSync(join(claude, "projects/x"), { recursive: true });
    const now = Date.now();
    const path = (s: string) => join(claude, "projects/x", `${s}.jsonl`);
    const turn = (session: string, t: number, text: string) => {
      for (const [hook_event_name, at] of [["UserPromptSubmit", t], ["Stop", t + 1000]] as const) {
        record({ session_id: session, hook_event_name, cwd: dir, prompt: "go", transcript_path: path(session) }, at, state);
        if (hook_event_name === "UserPromptSubmit") writeFileSync(join(dir, "a.txt"), text);
      }
    };
    turn("old-gone", now - 40 * DAY, "one\n");
    turn("old-kept", now - 40 * DAY, "two\n");
    turn("new-gone", now - 2 * DAY, "three\n");
    writeFileSync(path("old-kept"), "{}\n");
    // Another repository, with nothing left worth keeping.
    const second = repo(temp("second"), { "q.txt": "q\n" });
    record({ session_id: "old-gone", hook_event_name: "SessionStart", cwd: second }, now - 40 * DAY, state);
    const dirs = () => readdirSync(join(state, "rec")).filter((d) => d !== "sessions").length;
    expect(dirs()).toBe(2);
    // Transcripts nowhere to be seen: a folder that moved, not sessions that are gone.
    expect(clean(now, state, join(claude, "nowhere"))).toBe(0);
    expect(clean(now, state, claude)).toBe(3);
    expect(dirs()).toBe(1);
    const left = readEvents(wt.repo);
    expect([...new Set(left.map((e) => e.session))]).toEqual(["old-kept", "new-gone"]);
    for (const e of left) expect(names(wt, e.tree)).toEqual(["a.txt", "sub/b.txt"]);
    expect(sgit(wt.repo, ["cat-file", "-p", `${left[1]?.tree}:a.txt`]).out).toBe("two\n");
    expect(sgit(wt.repo, ["fsck", "--connectivity-only"]).ok).toBe(true);
    turn("next", now, "four\n");
    expect(readEvents(wt.repo)).toHaveLength(6);
    expect(existsSync(path("old-kept"))).toBe(true);
    expect(clean(now, state, claude)).toBe(0);
    expect(existsSync(eventsPath(wt.repo))).toBe(true);
  });
});

describe("files that are not jester's", () => {
  test("Claude Code's settings are replaced whole, through a link, keeping a copy", () => {
    const dir = temp("settings");
    writeFileSync(join(dir, "real.json"), '{"model":"x"}', { mode: 0o600 });
    symlinkSync(join(dir, "real.json"), join(dir, "settings.json"));
    writeSettings({ model: "x", hooks: {} }, join(dir, "settings.json"));
    expect(lstatSync(join(dir, "settings.json")).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "real.json"), "utf8"))).toEqual({ model: "x", hooks: {} });
    expect(statSync(join(dir, "real.json")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dir, "settings.json.before-jester"), "utf8")).toBe('{"model":"x"}');
    expect(readdirSync(dir).sort()).toEqual(["real.json", "settings.json", "settings.json.before-jester"]);
  });

  test("a settings file that cannot be read keeps every folder out", () => {
    const dir = temp("unreadable"); // reading a folder as a file fails
    expect(forbidden("/any/where", loadConfig(dir).never)).toBe(true);
    expect(forbidden("/any/where", loadConfig(join(dir, "none.toml")).never)).toBe(false);
  });
});

test("a transcript is read in pieces, wherever they are cut", () => {
  const path = join(temp("pieces"), "t.jsonl");
  const line = (i: number, text: string) => JSON.stringify({ type: "user", uuid: `p${i}`, timestamp: new Date(1e12 + i).toISOString(), message: { content: text } }) + "\n";
  const long = "é漢🃏".repeat(700_000); // longer than a piece, cut inside a letter
  writeFileSync(path, line(0, "first") + line(1, long) + line(2, "third"));
  const t = new Transcript(path);
  expect(t.update()).toBe(true);
  expect(t.turns.map((x) => x.prompt.length)).toEqual([5, long.length, 5]);
  expect(t.turns[1]?.prompt === long).toBe(true);
  expect(t.update()).toBe(false);
  const next = line(3, "fourth");
  appendFileSync(path, next.slice(0, 30));
  t.update();
  appendFileSync(path, next.slice(30));
  t.update();
  expect(t.turns.at(-1)?.prompt).toBe("fourth");
  rmSync(path);
  expect(t.update()).toBe(false);
});
