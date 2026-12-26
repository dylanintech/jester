// The diff pane: one turn's diff, or every turn's together, beside the session it is about.
//
//   Claude Code scrolls ──► the turn on screen ──► this pane shows it
//   you step to a turn here ──────────────────────► Claude Code scrolls to its prompt

import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { relative } from "node:path";
import { tilde } from "./config.ts";
import { color, diff, fileBar, paint, rows, type FileDiff, type Row } from "./diff.ts";
import { holdDiff, readView, scrollTo, viewPath, type View } from "./rex.ts";
import { findTranscript, integrate, liveSessions, Session, sessionOf, type Change } from "./session.ts";
import { Settings } from "./settings.ts";
import { resting, setNeverRead, worktreeOf } from "./shadow.ts";
import { Terminal, type Input } from "./term.ts";

/** Rows further apart than this in the transcript are not on screen together. */
const APART = 60;

/**
 * The turn the person is looking at, from the rows on screen. -1 when they say nothing.
 *
 * After a big jump Claude Code does not say that the rows it left are gone. Those are far from
 * the row reported last: they go into `gone`, and count again once reported again.
 */
export function turnInView(view: View, placeOf: (row: string) => { turn: number; n: number } | null, last: number, gone: Map<string, number>): number {
  if (view.bottom) return last;
  const all = Object.entries(view.rows).flatMap(([row, [lines, report]]) => {
    const place = placeOf(row);
    return place && gone.get(row) !== report ? [{ row, lines, report, ...place }] : [];
  });
  const newest = all[0];
  all.sort((a, b) => a.n - b.n);
  let from = newest ? all.indexOf(newest) : 0;
  let to = from;
  while (from > 0 && (all[from] as { n: number }).n - (all[from - 1] as { n: number }).n <= APART) from--;
  while (to + 1 < all.length && (all[to + 1] as { n: number }).n - (all[to] as { n: number }).n <= APART) to++;
  const seen = new Map<number, number>();
  all.forEach((r, i) => {
    if (i < from || i > to) gone.set(r.row, r.report);
    else seen.set(r.turn, (seen.get(r.turn) ?? 0) + r.lines);
  });
  let best = -1;
  for (const [t, lines] of seen) if (best < 0 || lines > (seen.get(best) as number) || (lines === seen.get(best) && t > best)) best = t;
  return best;
}

export const titleOf = (prompt: string) => prompt.replace(/<\/?pasted_content[^>]*>/g, " ").replace(/\s+/g, " ").trim();

const HELP = " j k scroll · d u half page · g G ends · ← → turn · a all turns · t list · n p file · enter open or close it · e all files · s split · o options · q close";
const KEYS = ["← → turn", "a all", "t list", "n p file", "enter fold", "s split"];

/** The last row: a note, or as many keys as fit, and always how to get to the options and the rest. */
export function footer(note: string | null, width: number, dim: (text: string) => string): string {
  const end = "o options  ? keys ";
  const room = Math.max(0, width - end.length);
  let keys = "";
  for (const k of KEYS) if (keys.length + k.length + 2 < room) keys += (keys ? "  " : " ") + k;
  return (paint(note ?? dim(keys), room, null)[0] as string) + dim(end.slice(0, width));
}

export async function runPane(id: string, block: string | null): Promise<number> {
  const about = await Terminal.ask();
  const term = new Terminal();
  const settings = new Settings(term, about.colors);
  let { p } = settings.colors;
  let release = block ? holdDiff(id, block) : () => {};

  let session: Session | null = null;
  let changes: Change[][] = [];
  let turn = 0;
  let all = false;
  let split = settings.cfg.layout === "split";
  const folds = new Map<string, boolean>(); // files opened or closed by hand
  let pick: number | null = null; // the file n and p went to, until the next scroll
  let list: number | null = null; // the turn list, and the row selected in it
  let help = false;
  let deaf = false; // Claude Code does not answer: it was started before jester was installed
  let unrecorded: string | null = null; // why this folder is not being recorded
  let missing = ""; // the prompt Claude Code was asked to scroll to and no longer has
  let shown: Row[] = [];
  let files: FileDiff[] = [];
  let busy = true;
  const tops = new Map<string, number>(); // where each diff was scrolled to
  const key = () => (all ? "all" : String(turn));
  const top = () => tops.get(key()) ?? 0;

  // ─── diffs, worked out once and kept ────────────────────────────────────────────────────
  const cache = new Map<string, Promise<FileDiff[]>>();
  const sizes = new Map<string, number>(); // lines of each, once it is there
  const sign = (cs: Change[]) => cs.map((c) => [c.path, ...[c.before, c.after].map((s) => (!s ? "-" : "blob" in s ? s.blob : Bun.hash(s.text)))].join(":")).join("|");
  const diffOf = (cs: Change[]): Promise<FileDiff[]> => {
    const { syntax } = settings.colors;
    const { context } = settings.cfg;
    const k = `${syntax}|${context}|${sign(cs)}`;
    let hit = cache.get(k);
    if (!hit) {
      cache.set(k, (hit = diff(cs, syntax, context)));
      void hit.then((files) => {
        sizes.set(k, files.reduce((n, f) => n + 1 + f.hunks.reduce((m, h) => m + h.lines.length, 0), 0));
        // The oldest go first. The last few are the one on screen and its neighbours.
        let lines = [...sizes.values()].reduce((a, b) => a + b, 0);
        for (const old of [...sizes.keys()].slice(0, -3)) {
          if (lines <= 100_000 && sizes.size <= 60) break;
          lines -= sizes.get(old) as number;
          sizes.delete(old);
          cache.delete(old);
        }
      });
    }
    return hit;
  };
  const wanted = () => (all ? integrate(changes) : (changes[turn] ?? []));
  const name = (path: string) => {
    const cwd = session?.transcript.cwd || process.cwd();
    const rel = relative(cwd, path);
    return rel.startsWith("..") ? tilde(path) : rel;
  };
  const isClosed = (f: FileDiff) => folds.get(`${key()}|${f.path}`) ?? f.fold !== null;
  const layout = () => {
    shown = rows(files, { p, split, width: term.size.w }, name, isClosed);
  };
  let filesOf = ""; // which diff `files` is
  let asked = 0;
  const show = async () => {
    const mine = ++asked;
    busy = true;
    const slow = setTimeout(draw, 80); // the header at once, when the diff takes a moment
    const got = await diffOf(wanted());
    clearTimeout(slow);
    if (mine !== asked) return; // moved on meanwhile
    busy = false;
    if (got === files && filesOf === key()) return draw();
    if (filesOf !== key()) pick = null;
    files = got;
    filesOf = key();
    layout();
    draw();
    // The neighbours, so the next step is instant.
    if (!all) for (const i of [step(1), step(-1)]) if (i !== null) void diffOf(changes[i] as Change[]);
  };

  // ─── drawing ────────────────────────────────────────────────────────────────────────────
  let head = 2; // rows above the diff: the bar, the title, and the settings while they are open
  const body = () => Math.max(1, term.size.h - head - 1);
  let hits: { y: number; from: number; to: number; act: (x: number) => void }[] = [];
  const draw = () => term.frame(render);
  const render = () => {
    const { w, h } = term.size;
    hits = [];
    const turns = session?.turns ?? [];
    const out: string[] = [];
    // ‹ turn 3/18 ›  all turns                                    4 files +120 −8
    let x = 0;
    let bar = "";
    const add = (text: string, act?: () => void) => {
      const width = Bun.stringWidth(text);
      if (act) hits.push({ y: 0, from: x, to: x + width, act });
      bar += text;
      x += width;
    };
    const on = (is: boolean, text: string) => (is ? `\x1b[1m${text}\x1b[22m` : color(p.dim, text));
    add(color(p.dim, " ‹ "), () => go(step(-1)));
    add(on(!all, `turn ${turns.length ? turn + 1 : 0}/${turns.length}`), () => setAll(false));
    add(color(p.dim, " ›  "), () => go(step(1)));
    add(on(all, "all turns"), () => setAll(true));
    const plus = files.reduce((n, f) => n + f.added, 0);
    const minus = files.reduce((n, f) => n + f.removed, 0);
    const sum = busy && filesOf !== key() ? color(p.dim, "… ") : files.length ? `${color(p.dim, `${files.length} file${files.length > 1 ? "s" : ""}`)} ${color(p.green, `+${plus}`)} ${color(p.red, `−${minus}`)} ` : "";
    out.push(bar + " ".repeat(Math.max(1, w - x - Bun.stringWidth(sum))) + sum);
    const title = all ? `every turn of this session, as one diff` : titleOf(turns[turn]?.prompt ?? "");
    out.push(paint(` ${color(p.accent, title)}`, w, null)[0] as string);

    head = 2;
    if (settings.at !== null) {
      const panel = settings.rows(w);
      panel.forEach((r, k) => hits.push({ y: 2 + k, from: 0, to: w, act: (x) => (settings.click(k, x), obey(), draw()) }));
      out.push(...panel);
      head += panel.length;
    }

    if (list !== null) {
      const from = Math.max(0, Math.min(list - Math.floor(body() / 2), turns.length - body()));
      turns.slice(from, from + body()).forEach((t, k) => {
        const i = from + k;
        const n = changes[i]?.length ?? 0;
        hits.push({ y: head + k, from: 0, to: w, act: () => ((list = null), go(i)) });
        const line = ` ${String(i + 1).padStart(3)}  ${n ? `${String(n).padStart(3)} file${n > 1 ? "s" : " "}` : "        ·"}  ${titleOf(t.prompt)}`;
        out.push(paint(n ? line : color(p.dim, line), w, i === list ? p.hunk : null)[0] as string);
      });
    } else if (!shown.length) {
      const says = !session ? "Waiting for the session's first turn." : busy ? "" : all ? "No files changed in this session." : "No files changed in this turn.";
      out.push("", color(p.dim, `  ${says}`));
    } else {
      const t = clamp(top());
      const now = current();
      shown.slice(t, t + body()).forEach((r, k) => {
        // Inside a file, its header stays at the top.
        const bar = r.part === "bar" || (k === 0 && r.part === "body");
        if (!bar) return void out.push(r.text);
        const f = files[r.file] as FileDiff;
        hits.push({ y: head + k, from: 0, to: w, act: () => toggle(r.file) });
        out.push(fileBar(f, { p, split, width: w }, name, isClosed(f), r.file === now));
      });
    }
    while (out.length < h - 1) out.push("");
    const gone = !all && missing !== "" && missing === turns[turn]?.id;
    const note = gone ? " Compacted: Claude Code no longer has this turn" : unrecorded ? ` Shell changes are not in here: ${unrecorded}` : deaf ? " Restart this session to scroll the two together" : settings.cfg.problem ? ` ${settings.cfg.problem}` : "";
    if (settings.at !== null) out[h - 1] = paint(color(p.dim, ` ${settings.keys.map((k) => k.join(" ")).join("   ")}`), w, null)[0] as string;
    else if (help) out[h - 1] = paint(color(p.dim, HELP), w, null)[0] as string;
    else out[h - 1] = footer(note ? color(p.accent, note) : null, w, (t) => color(p.dim, t));
    term.draw(out.slice(0, h));
  };

  // ─── moving ─────────────────────────────────────────────────────────────────────────────
  /** The nearest turn that way that changed something. */
  const step = (by: 1 | -1): number | null => {
    for (let i = turn + by; i >= 0 && i < changes.length; i += by) if (changes[i]?.length) return i;
    return null;
  };
  // The prompt stepped to from here. While it is on screen, this pane stays on its turn, even
  // when a longer one fills more of the screen.
  let held = "";
  let arriving = 0;
  let settled = 0; // when a prompt that is gone was answered for
  const go = (i: number | null) => {
    if (i === null || !session?.turns[i]) return;
    turn = i;
    all = false;
    if (block) {
      held = (session.turns[i] as { id: string }).id;
      arriving = Date.now() + 1500;
      settled = 0;
      scrollTo(block, id, held, session.transcript.afterCut(held));
    }
    void show();
  };
  const setAll = (is: boolean) => {
    if (all === is) return;
    all = is;
    void show();
  };
  const clamp = (t: number) => Math.max(0, Math.min(t, shown.length - body()));
  const scroll = (by: number) => {
    pick = null;
    tops.set(key(), clamp(clamp(top()) + by));
    draw();
  };
  /** The file the keys act on: the one gone to, else the one at the top. */
  const current = () => pick ?? shown[clamp(top())]?.file ?? 0;
  const startOf = (file: number) => shown.findIndex((r) => r.file === file);
  const toFile = (by: 1 | -1) => {
    const now = current();
    // Back goes to the start of this file first.
    const to = by < 0 && pick === null && clamp(top()) > startOf(now) ? now : Math.max(0, Math.min(files.length - 1, now + by));
    pick = to;
    tops.set(key(), clamp(startOf(to)));
    draw();
  };
  const toggle = (file: number, to?: boolean) => {
    const f = files[file];
    if (!f) return;
    const above = startOf(file) < clamp(top());
    folds.set(`${key()}|${f.path}`, to ?? !isClosed(f));
    layout();
    pick = file;
    if (above) tops.set(key(), startOf(file)); // it was closed from inside: stay at it
    draw();
  };
  const toggleAll = () => {
    const now = current();
    const close = files.some((f) => !isClosed(f));
    for (const f of files) folds.set(`${key()}|${f.path}`, close);
    layout();
    pick = now;
    tops.set(key(), clamp(startOf(now)));
    draw();
  };

  /** When the settings file changed, here or in an editor: look the way it says now. */
  const obey = () => {
    const was = settings.cfg;
    if (!settings.poll()) return;
    const { cfg } = settings;
    ({ p } = settings.colors);
    if (cfg.layout !== was.layout) split = cfg.layout === "split";
    if (session && JSON.stringify([cfg.never, cfg.moved]) !== JSON.stringify([was.never, was.moved])) {
      setNeverRead(null);
      session = new Session(id, session.transcript.path, cfg);
      reload();
    }
    layout();
    void show();
  };

  let quit: () => void = () => {};
  const onKey = (k: string) => {
    if (settings.at !== null && k !== "ctrl-c") {
      settings.key(k);
      obey();
      return draw();
    }
    if (list !== null) {
      const most = (session?.turns.length ?? 1) - 1;
      if (k === "j" || k === "down") list = Math.min(most, list + 1);
      else if (k === "k" || k === "up") list = Math.max(0, list - 1);
      else if (k === "enter") {
        const i = list;
        list = null;
        return go(i);
      } else if (k === "ctrl-c") return quit();
      else list = null;
      return draw();
    }
    switch (k) {
      case "q":
      case "ctrl-c":
        return quit();
      case "j":
      case "down":
        return scroll(1);
      case "k":
      case "up":
        return scroll(-1);
      case "d":
      case "ctrl-d":
        return scroll(Math.floor(body() / 2));
      case "u":
      case "ctrl-u":
        return scroll(-Math.floor(body() / 2));
      case " ":
      case "pagedown":
        return scroll(body() - 2);
      case "pageup":
        return scroll(2 - body());
      case "g":
      case "home":
        return scroll(-Infinity);
      case "G":
      case "end":
        return scroll(shown.length);
      case "n":
        return toFile(1);
      case "p":
        return toFile(-1);
      case "left":
      case "h":
      case "[":
        return go(step(-1));
      case "right":
      case "l":
      case "]":
        return go(step(1));
      case "a":
        return setAll(!all);
      case "t":
        list = turn;
        return draw();
      case "s":
        split = !split;
        layout();
        return draw();
      case "enter":
      case "x":
        return toggle(current());
      case "e":
        return toggleAll();
      case "o":
        list = null;
        settings.at = 0;
        return draw();
      case "?":
        help = !help;
        return draw();
    }
  };
  const onInput = (e: Input) => {
    if (e.type === "key") return onKey(e.key);
    if (e.kind === "wheel") {
      if (list === null || settings.at !== null) scroll(e.dir);
      else onKey(e.dir > 0 ? "j" : "k");
    } else if (e.kind === "down") hits.find((x) => x.y === e.y && e.x >= x.from && e.x < x.to)?.act(e.x);
  };

  // ─── keeping up ─────────────────────────────────────────────────────────────────────────
  /** Work out every turn again. */
  const reload = () => {
    changes = session?.changes() ?? [];
    const wt = session?.transcript.cwd ? worktreeOf(session.transcript.cwd) : null;
    unrecorded = wt && resting(wt);
  };
  const begin = (sid: string): boolean => {
    const path = findTranscript(sid);
    if (!path) return false;
    id = sid;
    session = new Session(sid, path);
    reload();
    turn = Math.max(0, session.turns.length - 1);
    tops.clear();
    return true;
  };

  term.start(onInput, () => {
    layout();
    draw();
  });
  begin(id);
  let seen = 0;
  const gone = new Map<string, number>();
  /** Follow Claude Code's scroll. The file changes only when what is on screen does. */
  const follow = () => {
    if (!block || !session) return;
    let at = 0;
    try {
      const asked = viewPath(id, "step");
      if (existsSync(asked)) {
        const by = readFileSync(asked, "utf8").trim() === "left" ? -1 : 1;
        rmSync(asked, { force: true });
        return go(step(by));
      }
      at = statSync(viewPath(id, "json")).mtimeMs;
    } catch {
      return;
    }
    if (at === seen) return;
    const view = readView(id);
    if (!view) return;
    deaf = false;
    if (missing !== (view.missing ?? "")) {
      missing = view.missing ?? "";
      draw();
    }
    if (held) {
      const here = Object.keys(view.rows).some((r) => r.endsWith(held));
      if (!here && missing !== held && Date.now() < arriving) return; // still on its way
      if (!here && missing === held && !settled) settled = Date.now() + 700;
      const stay = here || Date.now() < settled;
      if (!stay) held = "";
      else return void (seen = at);
    }
    seen = at;
    const i = turnInView(view, (r) => session!.transcript.placeOf(r), session.turns.length - 1, gone);
    if (i < 0 || i === turn) return;
    turn = i;
    if (!all) void show();
    else draw();
  };
  let lastLook = 0;
  const catchUp = () => {
    if (!session) {
      if (begin(id)) void show();
      return;
    }
    // While a turn runs, its diff runs to now. A snapshot of a big folder is not free, so
    // the wait grows with what the last one took.
    if (Date.now() < lastLook) return;
    const count = session.turns.length;
    if (!session.transcript.update()) return;
    const started = Date.now();
    const atEnd = turn >= count - 1;
    reload();
    lastLook = Date.now() + Math.max(500, (Date.now() - started) * 5);
    if (atEnd && session.turns.length > count && (!block || readView(id)?.bottom !== false)) turn = session.turns.length - 1;
    void show();
  };
  let pid: number | undefined;
  /** Stay with the Claude Code process: into the session /clear starts, and out when it ends. */
  const keepWith = () => {
    if (!block) return;
    pid ??= liveSessions().get(id)?.pid;
    if (!pid) return;
    try {
      process.kill(pid, 0);
    } catch {
      return quit();
    }
    const now = sessionOf(pid);
    if (!now || now === id) return;
    release();
    id = now;
    release = holdDiff(id, block);
    session = null;
    changes = [];
    files = [];
    shown = [];
    filesOf = missing = held = "";
    seen = turn = 0;
    gone.clear();
    all = false;
    if (begin(id)) void show();
    else {
      busy = false;
      draw();
    }
  };
  const timers = [setInterval(follow, 40), setInterval(catchUp, 300), setInterval(keepWith, 500), setInterval(obey, 500)];
  void show();
  follow();
  // A session that was running before this pane does not report yet: ask it to.
  const silent = () => block !== null && session !== null && !existsSync(viewPath(id, "json"));
  const hello = setTimeout(() => {
    if (!silent()) return;
    scrollTo(block as string, id, "");
    setTimeout(() => {
      deaf = silent();
      if (deaf) draw();
    }, 1500);
  }, 1500);
  await new Promise<void>((done) => {
    quit = done;
    process.on("SIGTERM", done);
    process.on("SIGHUP", done);
  });
  timers.forEach(clearInterval);
  clearTimeout(hello);
  term.stop();
  release();
  return 0;
}
