import { expect, test } from "bun:test";
import { look, Statuses, statusIn } from "../src/status.ts";
import { readColors } from "../src/term.ts";
import { circus, colorsOf } from "../src/theme.ts";

const claude = { effective_app: "claude-code" };

test("a pane's status is what Claude Code reported there", () => {
  expect(statusIn([])).toBeNull();
  expect(statusIn([{ state: "working", effective_app: "cargo" }])).toBeNull(); // left by another program
  expect(statusIn([{ ...claude, state: "done" }])).toEqual({ state: "done" });
  expect(statusIn([{ ...claude, state: "blocked", kind: "permission" }])).toEqual({ state: "blocked", kind: "permission" });
  expect(statusIn([{ ...claude, state: "working" }, { ...claude, state: "blocked", kind: "question" }])).toEqual({ state: "blocked", kind: "question" });
  expect(statusIn([{ ...claude, state: "napping" }])).toEqual({ state: "idle" }); // as Rex's docs ask
});

test("no two statuses look the same, in the tent or out of it", () => {
  const { p } = colorsOf({ theme: "nord", syntax: "auto", background: "terminal", colors: {} }, readColors(""));
  const all = (["working", "blocked", "done", "error", "idle"] as const).map((state) => ({ state }));
  for (const palette of [p, circus(p)]) {
    const looks = all.map((s) => look(s, palette));
    expect(new Set(looks.map((l) => l.mark + l.color)).size).toBe(5);
    expect(new Set(looks.map((l) => l.word)).size).toBe(5);
  }
  expect(look({ state: "blocked", kind: "permission" }, p).word).toBe("needs permission");
  expect(look({ state: "blocked", kind: "new" }, p).word).toBe("needs you");
});

test("outside Rex, or in the background, Claude Code's own note is used", async () => {
  const live = new Map([
    ["a", { pid: 1, state: "blocked" as const, job: null }], // launchd: in no pane
    ["b", { pid: process.pid, state: "working" as const, job: "b" }],
  ]);
  expect([...(await new Statuses().of(live))]).toEqual([["a", { state: "blocked" }], ["b", { state: "working" }]]);
});
