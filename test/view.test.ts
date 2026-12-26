import { describe, expect, test } from "bun:test";
import { changedPart, diff, paint, pairs, rows, type Line } from "../src/diff.ts";
import { ago, items, tree, type Entry } from "../src/home.ts";
import { installed, withHooks, withoutHooks } from "../src/install.ts";
import { footer, titleOf, turnInView } from "../src/pane.ts";
import { parseInput, readColors, shiftOf } from "../src/term.ts";
import { colorsOf } from "../src/theme.ts";

const { p } = colorsOf({ theme: "github", syntax: "auto", background: "terminal", colors: {} }, readColors(""));
const bare = (s: string) => Bun.stripANSI(s);

describe("the diff", () => {
  const change = (path: string, before: string | null, after: string | null) => ({ path, before: before === null ? null : { text: before }, after: after === null ? null : { text: after } });

  test("files, counts, line numbers and folds", async () => {
    const files = await diff([change("/w/a b.ts", "const a = 1\nlet b = 2\n", "const a = 1\nlet b = 3\n"), change("/w/bun.lock", "x\n", "y\n"), change("/w/gone.md", "bye\n", null), change("/w/img.png", null, "\0\0"), change("/w/new.txt", null, "hi")], "dark");
    expect(files.map((f) => [f.path, f.status, f.added, f.removed, f.note])).toEqual([
      ["/w/a b.ts", "changed", 1, 1, null],
      ["/w/bun.lock", "changed", 1, 1, null],
      ["/w/gone.md", "deleted", 0, 1, null],
      ["/w/img.png", "added", 0, 0, "Binary file"],
      ["/w/new.txt", "added", 1, 0, null],
    ]);
    const text = rows(files, { p, split: false, width: 40 }, (p) => p.slice(3)).map((r) => bare(r.text));
    const w = (s: string) => `│${s.padEnd(38)}│`;
    expect(text.slice(0, 7)).toEqual([`╭${"─".repeat(38)}╮`, w(` ▾ a b.ts${" ".repeat(22)} +1 −1 `), w("       ⋯   @@ -1,2 +1,2 @@"), w("   1   1   const a = 1"), w("   2     - let b = 2"), w("       2 + let b = 3"), `╰${"─".repeat(38)}╯`]);
    expect(text[8]).toBe(w(` ▸ bun.lock generated${" ".repeat(10)} +1 −1 `));
    expect(text[9]?.[0]).toBe("╰"); // closed: nothing inside
    expect(text).toContain(w("   1 + hi")); // a new file has one column of numbers
  });

  test("a line that looks like a header is still a line", async () => {
    const [f] = await diff([change("/q.sql", "-- a\n++ b\nz\n", "z\n")], "dark");
    expect(f).toMatchObject({ added: 0, removed: 2 });
  });

  test("every row is as wide as the pane, in both layouts, tabs and wide letters included", async () => {
    const files = await diff([change("/x.py", `def f():\n\treturn "${"é漢".repeat(40)}"\n`, `def f():\n\treturn "${"é漢".repeat(41)}" # ${"long ".repeat(30)}\n\n`)], "dark");
    for (const split of [false, true])
      for (const width of [30, 61, 120]) {
        const got = rows(files, { p, split, width }, (p) => p).map((r) => Bun.stringWidth(r.text));
        expect(new Set(got)).toEqual(new Set([width]));
      }
  });

  test("marks the part of a line that changed, by whole words", () => {
    expect(changedPart("let total = one + 2", "let total = two + 2")).toEqual({ a: [12, 15], b: [12, 15] });
    expect(changedPart("alpha beta", "something else")).toBeNull();
    expect(paint("one two three", 9, null).map(bare)).toEqual(["one two  ", "three    "]);
    expect(paint("abcdefghijkl", 5, null).map(bare)).toEqual(["abcde", "fghij", "kl   "]);
    const [row] = paint("ab", 4, "#000000");
    expect(bare(row as string)).toBe("ab  ");
  });

  test("pairs removed lines with the added ones beside them", () => {
    const l = (op: Line["op"], text: string): Line => ({ op, text, old: 0, new: 0 });
    expect(pairs([l(" ", "x"), l("-", "a"), l("-", "b"), l("+", "c")]).map(([a, b]) => [a?.text, b?.text])).toEqual([["x", "x"], ["a", "c"], ["b", undefined]]);
  });
});

describe("following the scroll", () => {
  // "2b": turn 2. Its place is twenty a turn, plus its letter.
  const of = (r: string) => ({ turn: Number(r[0]), n: Number(r[0]) * 20 + r.charCodeAt(1) });
  const view = (rows: Record<string, [number, number]>, bottom = false) => ({ rows, bottom });
  test("the turn with the most lines on screen, and the last one at the bottom", () => {
    expect(turnInView(view({ "1a": [3, 1], "2a": [5, 2], "2b": [9, 3] }), of, 7, new Map())).toBe(2);
    expect(turnInView(view({ "1a": [30, 1] }, true), of, 7, new Map())).toBe(7);
    expect(turnInView(view({}), of, 7, new Map())).toBe(-1);
  });
  test("a row left behind by a jump does not count until it is reported again", () => {
    const gone = new Map<string, number>();
    expect(turnInView(view({ "7a": [2, 9], "1a": [20, 4] }), of, 8, gone)).toBe(7);
    expect(turnInView(view({ "1a": [20, 4] }), of, 8, gone)).toBe(-1);
    expect(turnInView(view({ "1a": [20, 10] }), of, 8, gone)).toBe(1);
  });
  test("a prompt's title is one plain line", () => expect(titleOf('<pasted_content id="1">a\n b</pasted_content> c')).toBe("a b c"));
});

describe("home", () => {
  const e = (cwd: string, id: string, at: number): Entry => ({ cwd, id, at, title: `T${id}` });
  const list = [e("/h/w/p/jester", "1", 5), e("/h/w/p/tic", "2", 9), e("/h/w", "3", 1), e("/tmp/x", "4", 2)];
  const flat = (closed: string[] = [], search = "") => items(tree(list, "/h"), new Set(closed), search).map((i) => " ".repeat(i.depth) + (i.kind === "folder" ? i.folder.label : i.entry.title));

  test("folders nest, empty ones are joined, newest first", () => {
    expect(flat()).toEqual(["~/w", " p", "  tic", "   T2", "  jester", "   T1", " T3", "tmp/x", " T4"]);
    expect(flat(["/~/w/p"])).toEqual(["~/w", " p", " T3", "tmp/x", " T4"]);
    expect(flat(["/~/w/p"], "jester")).toEqual(["~/w", " p", "  jester", "   T1"]);
  });
  test("ages", () => expect([1e3, 12e4, 72e5, 2e8].map(ago)).toEqual(["now", "2m", "2h", "2d"]));
});

test("the diff pane always says where the options are", () => {
  for (const w of [20, 50, 80, 200])
    for (const note of [null, " Restart this session to scroll the two together"]) {
      const row = bare(footer(note, w, (t) => t));
      expect(row).toHaveLength(w);
      expect(row).toEndWith("o options  ? keys ");
    }
  expect(bare(footer(null, 80, (t) => t))).toStartWith(" ← → turn  a all  t list  n p file  enter fold  s split ");
});

test("hooks go in once, come out whole, and leave others alone", () => {
  const other = { hooks: { Stop: [{ hooks: [{ type: "command", command: "say hi" }] }] }, model: "x" };
  const once = withHooks(other);
  expect(installed(once)).toHaveLength(5);
  expect(withHooks(once)).toEqual(once);
  expect(withoutHooks(once)).toEqual(other);
});

test("keys and the wheel, several to a read", () => {
  expect(parseInput("j\x1b[D\x1b[<65;3;4M\r").map((i) => (i.type === "key" ? i.key : `${i.kind}${i.dir}`))).toEqual(["j", "left", "wheel1", "enter"]);
  // A late answer about colours is not typing.
  expect(parseInput("\x1b]11;rgb:1e1e/1e1e/2e2e\x07\x1b]10;rgb:ff/ff/ff\x1b\\\x1b[?62;22c\x1b_Gi=31;OK\x1b\\\x1b[6;16;8tq").map((i) => (i.type === "key" ? i.key : ""))).toEqual(["q"]);
});

test("rows that only moved are moved, not sent again", () => {
  const all = Array.from({ length: 60 }, (_, i) => `line ${i}`);
  const at = (t: number) => ["head", ...all.slice(t, t + 20), "foot"];
  expect(shiftOf(at(10), at(13))).toEqual({ by: 3, from: 1, to: 20 });
  expect(shiftOf(at(10), at(9))).toEqual({ by: -1, from: 1, to: 20 });
  expect(shiftOf(at(0), at(30))).toBeNull();
  expect(shiftOf(Array(20).fill(""), Array(20).fill(""))).toBeNull();
});
