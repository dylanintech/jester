// `jester`: every Claude Code session on this machine, as a tree of the folders they ran in.
// Opening one runs it right here, with its diffs beside it.

import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CLAUDE_DIR, forbidden, loadConfig, neverPaths, ROOT } from "./config.ts";
import { color, diff, paint, rows, type FileDiff } from "./diff.ts";
import { modInstalled } from "./install.ts";
import { titleOf } from "./pane.ts";
import { blocksOf, closeDiff, focus, openDiff } from "./rex.ts";
import { liveSessions, promptOf, type Change, type LiveSession } from "./session.ts";
import { Settings } from "./settings.ts";
import { look, Statuses, type Status } from "./status.ts";
import { between, bottom, inside, layout, Stickers, top as above } from "./stickers.ts";
import { Terminal, type Input } from "./term.ts";
import { circus } from "./theme.ts";

/** What the settings panel shows its colours on when there is no diff around. */
const SAMPLE: Change = {
  path: "/bells.ts",
  before: { text: `// How many bells are on the hat?\nexport function bells(horns: number): string {\n  const each = 1;\n  return "ring ".repeat(horns);\n}\n` },
  after: { text: `// How many bells are on the hat?\nexport function bells(horns = 3): string {\n  const each = 1;\n  if (!horns) return "no hat";\n  return "ring ".repeat(horns * each);\n}\n` },
};

export interface Entry {
  id: string;
  cwd: string;
  title: string;
  at: number;
}

export interface Folder {
  path: string;
  label: string;
  folders: Folder[];
  sessions: Entry[];
}

export type Item = { kind: "folder"; folder: Folder; depth: number } | { kind: "session"; entry: Entry; depth: number };

function slice(path: string, from: number, size: number): string {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(size);
    return buf.toString("utf8", 0, readSync(fd, buf, 0, size, from));
  } finally {
    closeSync(fd);
  }
}

/** Where a session ran and what it is called, from the two ends of its transcript. */
function read(path: string, size: number): { cwd: string; title: string } | null {
  const head = slice(path, 0, Math.min(size, 128 * 1024));
  const tail = size > 128 * 1024 ? slice(path, Math.max(0, size - 256 * 1024), 256 * 1024) : head;
  const last = (key: string) => {
    const m = [...tail.matchAll(new RegExp(`"${key}":("(?:[^"\\\\]|\\\\.)*")`, "g"))].pop();
    return m ? (JSON.parse(m[1] as string) as string) : "";
  };
  const cwd = head.match(/"cwd":("(?:[^"\\]|\\.)*")/)?.[1];
  if (!cwd) return null;
  let title = last("customTitle") || last("aiTitle");
  if (!title)
    for (const line of head.split("\n")) {
      try {
        const prompt = promptOf(JSON.parse(line));
        if (!prompt) continue;
        title = prompt;
        break;
      } catch {
        /* the cut-off last line */
      }
    }
  return title ? { cwd: JSON.parse(cwd), title: titleOf(title) } : null;
}

export function entries(dir = CLAUDE_DIR): Entry[] {
  const out: Entry[] = [];
  const never = neverPaths(loadConfig());
  const projects = join(dir, "projects");
  if (!existsSync(projects)) return out;
  for (const d of readdirSync(projects, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    for (const f of readdirSync(join(projects, d.name))) {
      if (!f.endsWith(".jsonl")) continue;
      try {
        const path = join(projects, d.name, f);
        const st = statSync(path);
        const facts = read(path, st.size);
        if (facts && !forbidden(facts.cwd, never)) out.push({ id: f.slice(0, -6), at: st.mtimeMs, ...facts });
      } catch {
        /* unreadable: not listed */
      }
    }
  }
  return out;
}

/** Pure: the sessions by folder. Folders with nothing of their own are joined to their child. */
export function tree(list: Entry[], home = homedir()): Folder[] {
  const root: Folder = { path: "", label: "", folders: [], sessions: [] };
  for (const e of list) {
    const short = e.cwd === home ? "~" : e.cwd.startsWith(home + "/") ? "~" + e.cwd.slice(home.length) : e.cwd;
    let at = root;
    for (const part of short.split("/").filter(Boolean)) {
      const path = `${at.path}/${part}`;
      let next = at.folders.find((f) => f.path === path);
      if (!next) at.folders.push((next = { path, label: part, folders: [], sessions: [] }));
      at = next;
    }
    at.sessions.push(e);
  }
  const newest = (f: Folder): number => Math.max(0, ...f.sessions.map((s) => s.at), ...f.folders.map(newest));
  const tidy = (f: Folder): Folder => {
    while (!f.sessions.length && f.folders.length === 1) {
      const only = f.folders[0] as Folder;
      f = { ...only, label: `${f.label}/${only.label}` };
    }
    f.folders = f.folders.map(tidy).sort((a, b) => newest(b) - newest(a));
    f.sessions.sort((a, b) => b.at - a.at);
    return f;
  };
  return root.folders.map(tidy).sort((a, b) => newest(b) - newest(a));
}

/** Pure: the rows of the tree. A search shows every match, folded away or not. */
export function items(folders: Folder[], closed: Set<string>, search = ""): Item[] {
  const want = search.toLowerCase();
  const walk = (f: Folder, depth: number): Item[] => {
    const sessions = f.sessions.filter((e) => !want || `${e.title} ${e.cwd}`.toLowerCase().includes(want));
    const inside = [...f.folders.flatMap((x) => walk(x, depth + 1)), ...sessions.map((entry): Item => ({ kind: "session", entry, depth: depth + 1 }))];
    if (want && !inside.length) return [];
    return [{ kind: "folder", folder: f, depth }, ...(closed.has(f.path) && !want ? [] : inside)];
  };
  return folders.flatMap((f) => walk(f, 0));
}

export function ago(ms: number): string {
  const m = ms / 60_000;
  return m < 1 ? "now" : m < 60 ? `${Math.floor(m)}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
}

export async function runHome(): Promise<number> {
  const about = await Terminal.ask();
  const term = new Terminal();
  term.cell = about.cell;
  const settings = new Settings(term, about.colors);
  const pictures = about.pictures && existsSync(join(ROOT, "assets/logo.webp"));
  const stickers = new Stickers();
  let { p } = settings.colors;
  let sample: FileDiff[] = [];
  const me = process.env.REX_BLOCK ?? null;
  const closed = new Set<string>();
  let folders = tree(entries());
  const statuses = new Statuses();
  let live: Map<string, LiveSession> = liveSessions();
  let doing = new Map<string, Status>();
  let search = "";
  let typing = false;
  let note = me ? (modInstalled() ? "" : "Run `jester install` once, so the diffs follow your scroll.") : "Not in Rex: sessions open without their diffs.";
  let list = items(folders, closed);
  let at = Math.max(0, list.findIndex((i) => i.kind === "session"));
  let top = 0;
  let first = { y: 0, rows: 0, x: 0 };

  const refresh = () => {
    const was = list[at];
    list = items(folders, closed, search);
    const same = list.findIndex((i) => (i.kind === "session" ? was?.kind === "session" && i.entry.id === was.entry.id : was?.kind === "folder" && i.folder.path === was.folder.path));
    if (same >= 0) at = same;
    else at = Math.max(0, search ? list.findIndex((i) => i.kind === "session") : Math.min(at, list.length - 1));
  };

  const draw = () => term.frame(render);
  const render = () => {
    const { w, h } = term.size;
    const { cell } = term;
    const place = layout(w, h, cell, pictures && settings.cfg.stickers === "on");
    void stickers.ready(place, cell);
    const ui = place.tent ? circus(p) : p;
    /** Plain text in the tent's white too, where the terminal's own colour would be used. */
    const ink = (row: string) => (place.tent ? color(ui.text, row.replace(/\x1b\[(39|0)m/g, (off) => off + color(ui.text, "").slice(0, -5))) : row);
    const out = above(place);
    const floor = bottom(place);
    if (!out.length && h >= 12) out.push("", " ".repeat(Math.max(0, Math.floor((w - 6) / 2))) + `\x1b[1m${color(p.accent, "jester")}\x1b[22m`, "");
    const room = Math.max(1, h - out.length - floor.length - 1);
    const box = place.tent ? inside(place.tent) : { x: Math.max(0, Math.floor((w - Math.min(w - 2, 84)) / 2)), width: Math.min(w - 2, 84) };
    const { width } = box;
    first = { y: out.length, rows: room, x: box.x };
    /** The rows of the list or the options, in the tent, and a line under it. */
    const show = (inner: string[], under: string | readonly (readonly [string, string])[]) => {
      for (let k = 0; k < room; k++) out.push(place.tent ? between(place, k, ink(inner[k] ?? " ".repeat(width))) : inner[k] ? " ".repeat(box.x) + inner[k] : "");
      const line = typeof under === "string" ? color(ui.dim, under) : place.tent ? under.map(([key, does]) => `${color(ui.accent, key)} ${does}`).join("   ") : color(ui.dim, under.map((k) => k.join(" ")).join("   "));
      out.push(...floor, " ".repeat(Math.max(0, Math.floor((w - Bun.stringWidth(line)) / 2))) + ink(line));
      term.draw(out.slice(0, h));
    };
    if (settings.at !== null) {
      const example = rows(sample, { p, split: settings.cfg.layout === "split", width }, (path) => path.slice(1));
      return show([...settings.rows(width, ui), ...example.map((r) => r.text)], settings.keys);
    }
    if (at < top) top = at;
    if (at >= top + room) top = at - room + 1;
    top = Math.max(0, Math.min(top, list.length - room));
    const inner: string[] = [];
    if (place.tent && list.length < room) {
      inner.push(" ".repeat(width)); // a little air under the garland
      first.y++;
    }
    for (const [k, i] of list.slice(top, top + room).entries()) {
      const guides = color(ui.dim, "│ ".repeat(i.depth));
      let line: string;
      if (i.kind === "folder") line = `${guides}${color(ui.dim, closed.has(i.folder.path) && !search ? "▸" : "▾")} \x1b[1m${i.folder.label}\x1b[22m`;
      else {
        const l = live.get(i.entry.id);
        const is = l && look(doing.get(i.entry.id) ?? { state: l.state }, ui);
        const dot = is ? color(is.color, is.mark) : color(ui.dim, "·");
        const word = is && width >= 56 ? is.word : "";
        const age = ago(Date.now() - i.entry.at);
        const when = word ? `${word} ${age.padStart(3)}` : age;
        const space = width - i.depth * 2 - 4 - when.length;
        let title = i.entry.title;
        if (Bun.stringWidth(title) > space) {
          while (Bun.stringWidth(title) > space - 1) title = title.slice(0, -1);
          title += "…";
        }
        line = `${guides}${dot} ${title}${" ".repeat(Math.max(1, space - Bun.stringWidth(title) + 1))}${is ? color(is.color, word) : ""}${color(ui.dim, when.slice(word.length))}`;
      }
      inner.push(paint(line, width, top + k === at ? ui.header : null)[0] as string);
    }
    if (!list.length) inner.push(paint(color(ui.dim, search ? "Nothing matches." : "No Claude Code sessions yet."), width, null)[0] as string);
    const says = note || settings.cfg.problem;
    show(inner, says && !typing ? says : typing || search ? `/${search}${typing ? "▏" : ""}` : [["enter", "open"], ["h l", "fold"], ["/", "search"], ["o", "options"], ["q", "quit"]]);
  };

  const resample = async () => {
    sample = await diff([SAMPLE], settings.colors.syntax, settings.cfg.context);
    draw();
  };
  /** When the settings file changed, here or in an editor: look the way it says now. */
  const obey = () => {
    if (!settings.poll()) return;
    ({ p } = settings.colors);
    folders = tree(entries()); // folders not to be read may have changed
    refresh();
    draw();
    if (settings.at !== null) void resample();
  };

  let looking = false;
  let over = false;
  /** Which sessions run, and what each is doing. */
  const watchSessions = async () => {
    if (looking || over) return;
    looking = true;
    const now = liveSessions();
    doing = await statuses.of(now);
    live = now;
    looking = false;
    if (!over) draw();
  };

  const open = async (e: Entry) => {
    const running = liveSessions().get(e.id);
    if (running && !running.job) {
      // Never the same session twice: go to where it already is.
      const block = (await blocksOf([running.pid])).get(running.pid);
      const wrong = block ? openDiff(block, e.id) : null;
      note = !block ? "That session is already running, outside Rex." : (wrong ?? (focus(block) ? "Already open: its pane has the focus." : "Already open in another Rex tab, and Rex could not go there."));
      return draw();
    }
    if (!existsSync(e.cwd)) {
      note = `${e.cwd} is gone, and Claude Code resumes a session only where it ran.`;
      return draw();
    }
    note = "";
    term.lend(() => {
      if (me) note = openDiff(me, e.id) ?? "";
      const r = Bun.spawnSync(running?.job ? ["claude", "attach", running.job] : ["claude", "--resume", e.id], { cwd: e.cwd, env: { ...process.env, JESTER: "1" }, stdio: ["inherit", "inherit", "inherit"] });
      if (me) closeDiff(me);
      if (r.exitCode) note = `claude ended with code ${r.exitCode}.`;
    });
    void stickers.ready(layout(term.size.w, term.size.h, term.cell, pictures && settings.cfg.stickers === "on"), term.cell, true); // it may have wiped them
    folders = tree(entries());
    refresh();
    draw();
    void watchSessions();
  };

  const fold = (is: boolean) => {
    const i = list[at];
    if (!i) return;
    if (i.kind === "folder" && closed.has(i.folder.path) !== is) is ? closed.add(i.folder.path) : closed.delete(i.folder.path);
    else if (is) at = Math.max(0, list.findLastIndex((x, k) => k < at && x.kind === "folder" && x.depth < i.depth));
    refresh();
  };
  const choose = () => {
    const i = list[at];
    if (i?.kind === "session") return open(i.entry);
    if (i) fold(!closed.has(i.folder.path));
    draw();
  };

  let quit: () => void = () => {};
  const move = (by: number) => (at = Math.max(0, Math.min(list.length - 1, at + by)));
  const onKey = (k: string) => {
    if (k === "ctrl-c") return quit();
    if (settings.at !== null) {
      settings.key(k);
      obey();
      return draw();
    }
    if (typing) {
      if (k === "enter") typing = false;
      else if (k === "esc") {
        typing = false;
        search = "";
      } else if (k === "backspace") search = search.slice(0, -1);
      else if (k === "up" || k === "down") move(k === "up" ? -1 : 1);
      else if (k.length === 1) search += k;
      refresh();
      return draw();
    }
    note = "";
    if (k === "q") return quit();
    if (k === "o") {
      settings.at = 0;
      void resample();
      return draw();
    }
    if (k === "enter" || k === " ") return choose();
    if (k === "j" || k === "down") move(1);
    else if (k === "k" || k === "up") move(-1);
    else if (k === "ctrl-d" || k === "pagedown") move(10);
    else if (k === "ctrl-u" || k === "pageup") move(-10);
    else if (k === "g" || k === "home") at = 0;
    else if (k === "G" || k === "end") at = Math.max(0, list.length - 1);
    else if (k === "h" || k === "left") fold(true);
    else if (k === "l" || k === "right") fold(false);
    else if (k === "/") {
      typing = true;
      search = "";
    } else if (k === "esc") search = "";
    refresh();
    draw();
  };
  const onInput = (e: Input) => {
    if (e.type === "key") return onKey(e.key);
    if (settings.at !== null) {
      if (e.kind !== "down") return;
      settings.click(e.y - first.y, e.x - first.x);
      obey();
      return draw();
    }
    if (e.kind === "wheel") move(e.dir);
    else if (e.kind === "down") {
      const i = top + e.y - first.y;
      if (e.y < first.y || e.y >= first.y + first.rows || !list[i]) return;
      if (i === at) return choose();
      at = i;
    } else return;
    draw();
  };
  term.start(onInput, draw);
  draw();
  void watchSessions();
  const timer = setInterval(watchSessions, 2000);
  const watch = setInterval(obey, 500);
  await new Promise<void>((done) => {
    quit = done;
    process.on("SIGTERM", done);
    process.on("SIGHUP", done);
  });
  over = true;
  clearInterval(timer);
  clearInterval(watch);
  stickers.forget();
  term.stop();
  return 0;
}
