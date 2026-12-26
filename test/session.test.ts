import { describe, expect, test } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { solveFile, undoWrite, unpatch, type Write } from "../src/history.ts";
import { record } from "../src/record.ts";
import { integrate, matchTurn, promptOf, readSides, Session, type Change } from "../src/session.ts";
import { forgetWorktrees, sgit, setNeverRead, snapshot, worktreeOf } from "../src/shadow.ts";
import { withLock } from "../src/store.ts";
import { repo, temp } from "./helpers.ts";

const cfg = { never: [], moved: [] };
const at = (t: number) => new Date(t).toISOString();
const prompt = (t: number, uuid: string, text: string) => JSON.stringify({ type: "user", uuid, timestamp: at(t), cwd: "/w", message: { content: text } });
const edit = (t: number, id: string, file: string, old: string, now: string, original: string | null) =>
  [
    JSON.stringify({ type: "assistant", uuid: `a-${id}`, timestamp: at(t), message: { content: [{ type: "tool_use", id, name: "Edit", input: { file_path: file, old_string: old, new_string: now } }] } }),
    JSON.stringify({ type: "user", uuid: `r-${id}`, timestamp: at(t + 1), message: { content: [{ type: "tool_result", tool_use_id: id }] }, toolUseResult: { filePath: file, oldString: old, newString: now, originalFile: original, structuredPatch: [] } }),
  ].join("\n");
const texts = (cs: Change[]) => {
  const got = readSides(cs.flatMap((c) => [c.before, c.after]));
  return cs.map((c, i) => [c.path.split("/").pop(), got[i * 2], got[i * 2 + 1]]);
};

describe("prompts", () => {
  const user = (content: unknown, more = {}) => promptOf({ type: "user", message: { content }, ...more });
  test("what you typed is a turn; what the harness wrote is not", () => {
    expect(user("fix it")).toBe("fix it");
    expect(user([{ type: "text", text: "see" }, { type: "image" }])).toBe("see\n[image]");
    expect(user("<command-message>ship</command-message>\n<command-name>/ship</command-name>\n<command-args>now</command-args>")).toBe("/ship now");
    expect(user("<command-name>/compact</command-name>")).toBeNull();
    expect(user("<task-notification>done</task-notification>")).toBeNull();
    expect(user("done", { origin: { kind: "task-notification" } })).toBeNull();
    expect(user("a summary", { isCompactSummary: true })).toBeNull();
    expect(user([{ type: "tool_result" }])).toBeNull();
  });
});

describe("a session with no recording", () => {
  test("its turns come from the transcript, and grow with it", () => {
    const dir = temp("plain");
    const file = join(dir, "x.ts");
    const log = join(dir, "s.jsonl");
    writeFileSync(file, "ONE\nTWO\nthree\n");
    writeFileSync(log, [prompt(1000, "p1", "one"), edit(2000, "t1", file, "one", "ONE", "one\ntwo\nthree\n"), prompt(3000, "p2", "nothing"), prompt(4000, "p3", "two"), edit(5000, "t2", file, "two", "TWO", null)].join("\n") + "\n");
    const s = new Session("none", log, cfg, temp("state"));
    const c = s.changes();
    expect(c.map(texts)).toEqual([[["x.ts", "one\ntwo\nthree\n", "ONE\ntwo\nthree\n"]], [], [["x.ts", "ONE\ntwo\nthree\n", "ONE\nTWO\nthree\n"]]]);
    expect(texts(integrate(c))).toEqual([["x.ts", "one\ntwo\nthree\n", "ONE\nTWO\nthree\n"]]);
    // A row of Claude Code's transcript → its turn, whatever kind of row it is.
    expect(["p1", "a-t1", "t1", "collapsed-a-t2", "nope"].map((r) => s.transcript.turnOfRow(r))).toEqual([0, 0, 0, 2, -1]);
    // Nothing was compacted, so every prompt is still there.
    expect(s.transcript.afterCut("p1")).toBe("");
    // Half a line is left for the next look.
    const next = prompt(6000, "p4", "more");
    appendFileSync(log, next.slice(0, 20));
    s.transcript.update();
    expect(s.turns).toHaveLength(3);
    appendFileSync(log, next.slice(20) + "\n");
    s.transcript.update();
    expect(s.turns.map((t) => t.id)).toEqual(["p1", "p2", "p3", "p4"]);
    // After a compaction, the turns before it lead to the first one after it.
    appendFileSync(log, `${JSON.stringify({ type: "system", subtype: "compact_boundary", uuid: "c1", timestamp: at(7000) })}\n`);
    s.transcript.update();
    expect(s.transcript.afterCut("p1")).toBe("");
    appendFileSync(log, `${prompt(8000, "p5", "after")}\n${prompt(9000, "p6", "later")}\n`);
    s.transcript.update();
    expect(["p1", "p4", "p5", "p6"].map((r) => s.transcript.afterCut(r))).toEqual(["p5", "p5", "", ""]);
  });

  test("a change made and undone is no change", () => {
    const c = (a: string, b: string): Change => ({ path: "/f", before: { text: a }, after: { text: b } });
    expect(integrate([[c("a", "b")], [c("b", "a")]])).toEqual([]);
  });

  test("a folder jester must not read stays out", () => {
    const dir = temp("never");
    const log = join(dir, "s.jsonl");
    writeFileSync(log, [prompt(1000, "p1", "go"), edit(2000, "t1", join(dir, "secret/x"), "a", "b", "a\n")].join("\n") + "\n");
    expect(new Session("none", log, { never: [join(dir, "secret")], moved: [] }, temp("state")).changes()).toEqual([[]]);
  });
});

describe("a recorded session", () => {
  test("turns are exact: shell changes in, another agent's files out", () => {
    const state = temp("state");
    const dir = repo(temp("repo"), { "a.ts": "a\n", "b.ts": "b\n", "c.ts": "c\n" });
    const logs = temp("logs");
    forgetWorktrees();
    const mine = join(logs, "me.jsonl");
    const theirs = join(logs, "them.jsonl");
    const hook = (session: string, log: string, event: string, t: number, more = {}) => record({ session_id: session, cwd: dir, hook_event_name: event, transcript_path: log, ...more }, t, state);
    hook("me", mine, "UserPromptSubmit", 10_000, { prompt: "change a" });
    hook("them", theirs, "UserPromptSubmit", 11_000, { prompt: "change c" });
    writeFileSync(join(dir, "a.ts"), "A\n"); // with the shell: the transcript says nothing of it
    writeFileSync(join(dir, "c.ts"), "C\n"); // the other agent, with its Edit tool
    writeFileSync(join(dir, "b.ts"), "B\n");
    writeFileSync(theirs, [prompt(11_000, "q1", "change c"), edit(12_000, "u1", join(dir, "c.ts"), "c", "C", "c\n")].join("\n") + "\n");
    writeFileSync(mine, prompt(10_050, "p1", "change a") + "\n");
    hook("them", theirs, "Stop", 13_000);
    hook("me", mine, "Stop", 14_000);
    writeFileSync(join(dir, "a.ts"), "later\n"); // after the turn: not part of it
    expect(texts(new Session("me", mine, cfg, state).changes()[0]!)).toEqual([
      ["a.ts", "a\n", "A\n"],
      ["b.ts", "b\n", "B\n"],
    ]);
  });

  test("a recorded turn finds its prompt by its words, then by its time", () => {
    const turns = [1000, 50_000, 90_000].map((ts, i) => ({ id: `${i}`, ts, prompt: ["go", "stop", "go"][i]!, writes: [] }));
    expect(matchTurn(turns, { t: 900, prompt: "go" })).toBe(0);
    expect(matchTurn(turns, { t: 90_100, prompt: "go" })).toBe(2);
    expect(matchTurn(turns, { t: 60_000, prompt: "<task-notification>" })).toBe(1);
  });

  test("a snapshot leaves your index alone, and never reads a folder it is told not to", () => {
    const dir = repo(temp("repo"), { "a.txt": "one\n", "exams/tracked.md": "answers\n" });
    writeFileSync(join(dir, "new.txt"), "new\n");
    forgetWorktrees();
    setNeverRead([join(dir, "exams")]);
    try {
      const wt = worktreeOf(dir, temp("state"))!;
      const tree = withLock(wt.repo, () => snapshot(wt))!;
      expect(sgit(wt.repo, ["ls-tree", "-r", "--name-only", tree]).out.trim().split("\n")).toEqual(["a.txt", "new.txt"]);
      expect(Bun.spawnSync(["git", "status", "--porcelain"], { cwd: dir }).stdout.toString()).toBe("?? new.txt\n");
      setNeverRead([dir]);
      expect(() => snapshot(wt)).toThrow("does not read");
    } finally {
      setNeverRead(null);
    }
  });
});

describe("a file's history", () => {
  const w = (o: Partial<Write>): Write => ({ ts: 0, file: "/f", created: false, original: undefined, hunks: [], ...o });
  test("edits undo, by their text or by their line numbers", () => {
    expect(undoWrite("a\nB\nB2\nc\n", w({ edits: [{ old: "b", new: "B\nB2", all: false }] }))).toBe("a\nb\nc\n");
    expect(unpatch("y\ny\ny\n", [{ oldStart: 2, oldLines: 1, newStart: 2, newLines: 2, lines: ["-x", "+y", "+y"] }])).toBe("y\nx\n");
  });
  test("a history comes back from today, when the transcript kept no copy", () => {
    const s = solveFile([w({ edits: [{ old: "one", new: "ONE", all: false }] }), w({ edits: [{ old: "two", new: "TWO", all: false }] })], "ONE\nTWO\n");
    expect(s.map((x) => [x.pre, x.post])).toEqual([["one\ntwo\n", "ONE\ntwo\n"], ["ONE\ntwo\n", "ONE\nTWO\n"]]);
  });
});
