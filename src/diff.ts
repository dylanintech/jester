// Changes, drawn the way a pull request draws them, in bat's colours.
//
//   before/ and after/ ──► git diff ──► hunks ───────────┐
//          └───────────► bat ─────────► coloured lines ──┴──► rows, as wide as the pane
//
// bat reads whole files, so a line in the middle of a long string or comment is coloured
// right even when the hunk does not show where it began.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { HUGE, NoText, readSides, type Change } from "./session.ts";
import type { Palette } from "./theme.ts";

export interface Line {
  /** " " unchanged, "-" removed, "+" added. */
  op: " " | "-" | "+";
  /** Line numbers, from 1. 0 on the side the line is not on. */
  old: number;
  new: number;
  text: string;
  /** The same text as bat colours it. */
  color?: string;
}

export interface FileDiff {
  path: string;
  status: "added" | "deleted" | "changed";
  added: number;
  removed: number;
  /** Shown instead of the lines. */
  note: string | null;
  /** Why it starts closed. */
  fold: string | null;
  hunks: { at: string; context: string; lines: Line[] }[];
}

export interface Look {
  p: Palette;
  split: boolean;
  width: number;
}

export interface Row {
  text: string;
  /** Which file it is part of. */
  file: number;
  /** Where in the file's box: its top edge, its header, inside, its bottom edge. */
  part: "top" | "bar" | "body" | "end";
}

/** More changed lines than this and the file starts closed, as on GitHub. */
const LARGE = 1500;
const GENERATED = /(^|\/)(bun\.lock|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|uv\.lock)$|\.min\.(js|css)$|\.snap$/;

let outs = 0;

/** A command's output, by way of a file in `cwd`: Bun's pipes take hundreds of MB for this. */
async function run(argv: string[], cwd: string): Promise<string> {
  const out = join(cwd, `out-${outs++}`);
  try {
    const p = Bun.spawn(argv, { cwd, stdin: "ignore", stdout: Bun.file(out), stderr: "ignore", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_DIR: "/dev/null" } });
    await p.exited;
    return readFileSync(out, "utf8");
  } catch {
    return ""; // not installed
  }
}

/** Pure: read the hunks out of `git diff --no-index old new`, by the number each file was given. */
export function parseDiff(out: string): Map<number, FileDiff["hunks"]> {
  const files = new Map<number, FileDiff["hunks"]>();
  let hunks: FileDiff["hunks"] = [];
  let a = 0;
  let b = 0;
  let left = 0;
  let right = 0;
  for (const l of out.split("\n")) {
    const lines = hunks[hunks.length - 1]?.lines;
    if (lines && (left > 0 || right > 0)) {
      const op = l[0] === "-" || l[0] === "+" ? l[0] : l[0] === "\\" ? null : " ";
      if (!op) continue;
      lines.push({ op, old: op === "+" ? 0 : a++, new: op === "-" ? 0 : b++, text: l.slice(1) });
      if (op !== "+") left--;
      if (op !== "-") right--;
      continue;
    }
    const file = l.match(/^diff --git .*?\/(?:old|new)\/(\d+)\//);
    if (file) {
      files.set(Number(file[1]), (hunks = []));
      continue;
    }
    const h = l.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/);
    if (!h) continue;
    a = Number(h[1]);
    b = Number(h[3]);
    left = Number(h[2] ?? 1);
    right = Number(h[4] ?? 1);
    hunks.push({ at: l.slice(0, l.indexOf(" @@") + 3), context: h[5] as string, lines: [] });
  }
  return files;
}

/** Work out the diff of some changes. */
export async function diff(changes: Change[], syntax: string, context = 3): Promise<FileDiff[]> {
  const texts = readSides(changes.flatMap((c) => [c.before, c.after]));
  const dir = mkdtempSync(join(tmpdir(), "jester-"));
  const wipe = () => rmSync(dir, { recursive: true, force: true });
  process.once("exit", wipe); // closed half way
  try {
    const files: FileDiff[] = [];
    const shown: { side: "old" | "new"; file: FileDiff; name: string; lines: number }[] = [];
    changes.forEach((c, i) => {
      const old = texts[i * 2] ?? null;
      const now = texts[i * 2 + 1] ?? null;
      const f: FileDiff = { path: c.path, status: c.before === null ? "added" : c.after === null ? "deleted" : "changed", added: 0, removed: 0, note: null, fold: null, hunks: [] };
      files.push(f);
      if (old instanceof NoText || now instanceof NoText) return void (f.note = (old instanceof NoText ? old : (now as NoText)).why);
      if (old?.includes("\0") || now?.includes("\0")) return void (f.note = "Binary file");
      if ((old?.length ?? 0) + (now?.length ?? 0) > HUGE) return void (f.note = "Too large to show");
      for (const [side, text] of [["old", old], ["new", now]] as const) {
        if (text === null) continue;
        const at = join(side, String(i));
        mkdirSync(join(dir, at), { recursive: true });
        // One newline at the end, always, so bat's lines for several files can be told apart.
        writeFileSync(join(dir, at, basename(c.path)), text);
        shown.push({ side, file: f, name: join(at, basename(c.path)), lines: text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0) });
      }
    });
    for (const side of ["old", "new"]) mkdirSync(join(dir, side), { recursive: true });
    const hunks = parseDiff(await run(["git", "diff", "--no-index", "--no-color", "--no-ext-diff", "--no-renames", `-U${context}`, `${dir}/old`, `${dir}/new`], dir));
    files.forEach((f, i) => {
      f.hunks = hunks.get(i) ?? [];
      for (const h of f.hunks) for (const l of h.lines) l.op === "+" ? f.added++ : l.op === "-" ? f.removed++ : 0;
      f.fold = GENERATED.test(f.path) ? "generated" : f.added + f.removed > LARGE ? "large" : null;
      if (!f.note && !f.hunks.length) f.note = "Empty file";
    });
    // bat, several files to a process and several processes at once.
    const want = shown.filter((s) => s.file.fold !== "generated" && s.file.hunks.length && s.lines && (s.side === "new" ? s.file.added || s.file.status !== "deleted" : s.file.removed));
    const batches: (typeof want)[] = [];
    let size = Infinity;
    for (const s of want) {
      if (size > 3000) {
        batches.push([]);
        size = 0;
      }
      (batches[batches.length - 1] as typeof want).push(s);
      size += s.lines;
    }
    await Promise.all(
      batches.map(async (batch) => {
        const out = (await run(["bat", "--color=always", "--style=plain", "--paging=never", "--wrap=never", "--tabs=0", "--decorations=never", `--theme=${syntax}`, "--", ...batch.map((s) => s.name)], dir)).split("\n");
        const total = batch.reduce((n, s) => n + s.lines, 0);
        if (out.length < total) return; // no bat, or not one line per line: shown plain
        let at = 0;
        for (const s of batch) {
          const lines = s.file.hunks.flatMap((h) => h.lines.filter((l) => (l.op === "-") === (s.side === "old")));
          // Copied: a piece of a string keeps the whole of it in memory, and these are pieces
          // of whole files. A diff that is kept would hold every file it touches.
          const own = Buffer.from(lines.map((l) => out[at + l[s.side] - 1]).join("\n")).toString("utf8").split("\n");
          lines.forEach((l, i) => (l.color = own[i]));
          at += s.lines;
        }
      }),
    );
    return files;
  } finally {
    process.off("exit", wipe);
    wipe();
  }
}

// ─── drawing ──────────────────────────────────────────────────────────────────────────────

const rgb = (hex: string, layer: 38 | 48) => {
  const n = parseInt(hex.slice(1), 16);
  return `\x1b[${layer};2;${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}m`;
};
const OFF = "\x1b[0m";

export const color = (hex: string, text: string) => `${rgb(hex, 38)}${text}\x1b[39m`;

const segments = new Intl.Segmenter();
const PLAIN = /^[\x20-\x7e]*$/;

/** Pure: where a line too long for `width` is broken: before a word, unless the word is wider still. */
export function breaks(text: string, width: number): Set<number> {
  const out = new Set<number>();
  if (text.length * 2 <= width || Bun.stringWidth(text) + 3 * (text.split("\t").length - 1) <= width) return out;
  let col = 0;
  let at = 0;
  for (const word of text.split(/(?<=\s)(?=\S)/)) {
    const solid = Bun.stringWidth(word.trimEnd());
    if (col > 0 && col + solid > width && solid <= width) {
      out.add(at);
      col = 0;
    }
    for (const ch of word) {
      const w = ch === "\t" ? 4 - (col % 4) : Bun.stringWidth(ch);
      if (col + w > width) col = 0;
      col += w;
    }
    at += word.length;
  }
  return out;
}

/**
 * Pure: one coloured line as rows of exactly `width` columns, on a background, with the
 * characters from `mark[0]` to `mark[1]` on a stronger one.
 */
export function paint(line: string, width: number, bg: string | null, mark: [number, number] | null = null, markBg: string | null = null): string[] {
  const base = bg ? rgb(bg, 48) : "\x1b[49m";
  const strong = markBg ? rgb(markBg, 48) : base;
  const rows: string[] = [];
  let row = base;
  let col = 0;
  let at = 0; // characters of the text itself
  let fg = "";
  let inMark = false;
  const cuts = breaks(line.includes("\x1b") ? Bun.stripANSI(line) : line, width);
  const put = (text: string, w: number, cut = false) => {
    if (cut || col + w > width) {
      rows.push(row + base + " ".repeat(width - col) + OFF);
      row = (inMark ? strong : base) + fg;
      col = 0;
    }
    row += text;
    col += w;
  };
  for (const part of line.split(/(\x1b\[[0-9;]*m)/)) {
    if (part.startsWith("\x1b[")) {
      fg = /^\x1b\[0?m$/.test(part) ? "" : fg + part;
      row += part + (fg ? "" : inMark ? strong : base);
      continue;
    }
    // Plain text that fits goes in whole; anything else a character at a time.
    if (!cuts.size && PLAIN.test(part) && col + part.length <= width && (!mark || at >= mark[1] || at + part.length <= mark[0])) {
      if (inMark) {
        inMark = false;
        row += base;
      }
      put(part, part.length);
      at += part.length;
      continue;
    }
    for (const { segment } of segments.segment(part)) {
      const now = mark !== null && at >= mark[0] && at < mark[1];
      if (now !== inMark) row += (inMark = now) ? strong : base;
      const cut = col > 0 && cuts.has(at);
      at += segment.length;
      if (segment === "\t") {
        const w = Math.min(4 - (col % 4), Math.max(1, width - col));
        put(" ".repeat(w), w, cut);
      } else if (segment >= " " && segment !== "\x7f") put(segment, Bun.stringWidth(segment), cut);
    }
  }
  rows.push(row + base + " ".repeat(Math.max(0, width - col)) + OFF);
  return rows;
}

/** Pure: the part of two versions of a line that differs, when most of it does not. */
export function changedPart(a: string, b: string): { a: [number, number]; b: [number, number] } | null {
  const most = Math.min(a.length, b.length);
  let start = 0;
  while (start < most && a[start] === b[start]) start++;
  let end = 0;
  while (end < most - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  // Whole words, so a change of one letter does not look like confetti.
  while (start > 0 && /\w/.test(a[start - 1] as string)) start--;
  while (end > 0 && /\w/.test(a[a.length - end] as string)) end--;
  const same = a.slice(0, start).trim().length + a.slice(a.length - end).trim().length;
  if (same * 3 < Math.max(a.trim().length, b.trim().length)) return null;
  return { a: [start, a.length - end], b: [start, b.length - end] };
}

/** Pure: removed lines beside the added lines that replaced them. */
export function pairs(lines: Line[]): [Line | null, Line | null][] {
  const out: [Line | null, Line | null][] = [];
  for (let i = 0; i < lines.length; ) {
    if ((lines[i] as Line).op === " ") {
      out.push([lines[i] as Line, lines[i] as Line]);
      i++;
      continue;
    }
    const del: Line[] = [];
    const add: Line[] = [];
    while (lines[i]?.op === "-") del.push(lines[i++] as Line);
    while (lines[i]?.op === "+") add.push(lines[i++] as Line);
    for (let k = 0; k < Math.max(del.length, add.length); k++) out.push([del[k] ?? null, add[k] ?? null]);
  }
  return out;
}

/** Every file as a box: its name on the top bar, its hunks inside, and only the bar when closed. */
export function rows(files: FileDiff[], look: Look, name: (path: string) => string, closed: (f: FileDiff) => boolean = (f) => f.fold !== null): Row[] {
  const p = look.p;
  const out: Row[] = [];
  const width = look.width - 2;
  const edge = color(p.border, "│");
  const rule = (a: string, b: string) => color(p.border, a + "─".repeat(width) + b);
  files.forEach((f, file) => {
    const push = (text: string) => out.push({ text: edge + text + OFF + edge, file, part: "body" });
    out.push({ text: rule("╭", "╮"), file, part: "top" });
    out.push({ text: fileBar(f, look, name, closed(f)), file, part: "bar" });
    if (!closed(f)) body(f, push);
    out.push({ text: rule("╰", "╯"), file, part: "end" });
  });
  return out;

  function body(f: FileDiff, push: (text: string) => void): void {
    if (f.note) return push(paint(color(p.dim, `  ${f.note}`), width, null)[0] as string);
    const most = f.hunks.reduce((n, h) => Math.max(n, ...h.lines.slice(-1).map((l) => Math.max(l.old, l.new))), 0);
    const digits = Math.max(3, String(most + 3).length);
    // A new or deleted file has one side, so one column of numbers.
    const both = f.status === "changed";
    const nums = (l: Line) => (both ? `${pad(l.old)} ${pad(l.new)}` : pad(l.old || l.new));
    const pad = (n: number) => (n ? String(n) : "").padStart(digits);
    const split = look.split && both;
    const cell = (l: Line | null, num: string, w: number, mark: [number, number] | null): string[] => {
      const gutter = num.length + 4;
      if (!l) return [`${rgb(p.header, 48)}${" ".repeat(w)}${OFF}`];
      const bg = l.op === "+" ? p.added : l.op === "-" ? p.removed : null;
      const side = l.op === "+" ? p.added_number : l.op === "-" ? p.removed_number : null;
      const sign = l.op === "+" ? color(p.green, "+") : l.op === "-" ? color(p.red, "-") : " ";
      const label = (n: string) => `${side ? rgb(side, 48) : ""}${rgb(p.dim, 38)} ${n} ${OFF}${bg ? rgb(bg, 48) : ""}`;
      return paint(l.color ?? l.text, Math.max(4, w - gutter), bg, mark, l.op === "+" ? p.added_word : p.removed_word).map((r, i) => (i ? label(" ".repeat(num.length)) + "  " : label(num) + sign + " ") + r);
    };
    for (const h of f.hunks) {
      const g = (both && !split ? digits * 2 + 1 : digits) + 2;
      push(`${rgb(p.hunk_number, 48)}${rgb(p.dim, 38)}${"⋯ ".padStart(g)}${OFF}${paint(color(p.dim, `  ${h.at} ${h.context}`), width - g, p.hunk)[0]}`);
      const beside = pairs(h.lines);
      const marks = new Map<Line, [number, number]>();
      for (const [a, b] of beside) {
        const m = a && b && a.op === "-" ? changedPart(a.text, b.text) : null;
        if (m) marks.set(a as Line, m.a).set(b as Line, m.b);
      }
      if (split) {
        const left = Math.floor((width - 1) / 2);
        const right = width - 1 - left;
        for (const [a, b] of beside) {
          const l = cell(a, pad(a?.old ?? 0), left, (a && marks.get(a)) ?? null);
          const r = cell(b, pad(b?.new ?? 0), right, (b && marks.get(b)) ?? null);
          const rest = (x: Line | null, w: number) => `${rgb(!x ? p.header : x.op === "+" ? p.added : p.removed, 48)}${" ".repeat(w)}${OFF}`;
          const blank = (x: Line | null, w: number) => (x?.op === " " ? " ".repeat(w) : rest(x, w));
          for (let i = 0; i < Math.max(l.length, r.length); i++) push(`${l[i] ?? blank(a, left)}${edge}${r[i] ?? blank(b, right)}`);
        }
      } else for (const l of h.lines) for (const r of cell(l, nums(l), width, marks.get(l) ?? null)) push(r);
    }
  }
}

/** A file's header: an arrow that says whether it is open, its name, what happened to it. */
export function fileBar(f: FileDiff, look: Look, name: (path: string) => string, closed: boolean, current = false): string {
  const p = look.p;
  const edge = color(p.border, "│");
  const width = look.width - 2;
  const tag = f.status === "added" ? color(p.green, " new") : f.status === "deleted" ? color(p.red, " deleted") : "";
  const why = closed && f.fold ? color(p.dim, ` ${f.fold}`) : "";
  const counts = `${f.added ? color(p.green, ` +${f.added}`) : ""}${f.removed ? color(p.red, ` −${f.removed}`) : ""} `;
  const room = Math.max(4, width - 3 - Bun.stringWidth(tag + why + counts));
  let shown = name(f.path);
  if (Bun.stringWidth(shown) > room) shown = "…" + shown.slice(-(room - 1));
  const dir = shown.slice(0, shown.lastIndexOf("/") + 1);
  const left = ` ${color(current ? p.accent : p.dim, closed ? "▸" : "▾")} ${color(p.dim, dir)}\x1b[1m${shown.slice(dir.length)}\x1b[22m${tag}${why}`;
  const gap = Math.max(0, width - Bun.stringWidth(left) - Bun.stringWidth(counts));
  return edge + (paint(left + " ".repeat(gap) + counts, width, p.header)[0] as string) + edge;
}
