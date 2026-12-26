// What a file held before and after each write an agent made with its file tools, worked out
// from what the transcript kept: sometimes the whole file, sometimes only the edit.

export interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

/** A file's text. null: the file does not exist. undefined: not known. */
export type Content = string | null | undefined;

export interface Write {
  ts: number;
  file: string;
  /** The write made the file. */
  created: boolean;
  /** The whole file before the write, when the transcript kept it. */
  original: Content;
  /** Write: the whole file after. */
  content?: string;
  /** Edit: what was replaced with what, in order. */
  edits?: { old: string; new: string; all: boolean }[];
  hunks: Hunk[];
}

function splitText(text: string): { lines: string[]; nl: boolean } {
  const nl = text.endsWith("\n");
  const lines = text === "" ? [] : (nl ? text.slice(0, -1) : text).split("\n");
  return { lines, nl };
}

function joinText(lines: string[], nl: boolean): string {
  return lines.join("\n") + (nl && lines.length ? "\n" : "");
}

function findBlock(lines: string[], block: string[], near: number): number {
  const fits = (at: number) => at >= 0 && at + block.length <= lines.length && block.every((l, i) => lines[at + i] === l);
  if (fits(near)) return near;
  let found = -1;
  for (let at = 0; at + block.length <= lines.length; at++) {
    if (!fits(at)) continue;
    if (found >= 0) return -1; // more than one place: do not guess
    found = at;
  }
  return found;
}

/** Undo a patch: the text before it, from the text after it. undefined when it does not fit. */
export function unpatch(after: string, hunks: Hunk[]): string | undefined {
  const { lines, nl } = splitText(after);
  let out = lines;
  for (const h of [...hunks].reverse()) {
    const body = h.lines.filter((l) => l[0] !== "\\");
    const now = body.filter((l) => l[0] !== "-").map((l) => l.slice(1));
    const was = body.filter((l) => l[0] !== "+").map((l) => l.slice(1));
    const at = now.length ? findBlock(out, now, Math.max(0, h.newStart - 1)) : Math.max(0, h.newStart - (h.newLines === 0 ? 0 : 1));
    if (at < 0) return undefined;
    out = [...out.slice(0, at), ...was, ...out.slice(at + now.length)];
  }
  return joinText(out, nl);
}

/** Apply a write to what the file held before it. */
export function applyWrite(before: Content, w: Write): Content {
  if (w.content !== undefined) return w.content;
  if (typeof before !== "string" || !w.edits) return undefined;
  let text = before;
  for (const e of w.edits) {
    if (e.old === "") {
      if (text !== "") return undefined;
      text = e.new;
      continue;
    }
    const at = text.indexOf(e.old);
    if (at < 0) return undefined;
    text = e.all ? text.split(e.old).join(e.new) : text.slice(0, at) + e.new + text.slice(at + e.old.length);
  }
  return text;
}

/** Undo a write: what the file held before it, from what it held after. */
export function undoWrite(after: Content, w: Write): Content {
  if (w.created) return null;
  if (typeof after !== "string") return undefined;
  if (w.edits && w.edits.every((e) => e.new !== "" && !e.all)) {
    let text: string | undefined = after;
    for (const e of [...w.edits].reverse()) {
      const parts: string[] = text.split(e.new);
      if (parts.length !== 2) {
        text = undefined;
        break;
      }
      text = parts.join(e.old);
    }
    if (text !== undefined) return text;
  }
  return w.hunks.length ? unpatch(after, w.hunks) : undefined;
}

export interface Solved {
  w: Write;
  pre: Content;
  post: Content;
}

/**
 * What one file held before and after each write, oldest first. `now` is what it holds on
 * disk today. Known content is carried forward from where the transcript kept the whole
 * file, then back from today, then forward again.
 */
export function solveFile(ws: Write[], now: Content): Solved[] {
  const s: Solved[] = ws.map((w) => ({ w, pre: w.created ? null : w.original, post: undefined }));
  const forward = () => {
    let cur: Content = undefined;
    for (const x of s) {
      if (x.pre === undefined) x.pre = cur;
      if (x.post === undefined) x.post = applyWrite(x.pre, x.w);
      cur = x.post;
    }
  };
  forward();
  let next: Content = now;
  for (let i = s.length - 1; i >= 0; i--) {
    const x = s[i] as Solved;
    if (x.post === undefined) x.post = next;
    if (x.pre === undefined) x.pre = undoWrite(x.post, x.w);
    next = x.pre;
  }
  forward();
  return s;
}
