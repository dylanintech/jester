// The terminal itself: raw input, the alternate screen, the mouse, and sending frames.

import type { TerminalColors } from "./theme.ts";

export type Input =
  | { type: "key"; key: string }
  | { type: "mouse"; kind: "down" | "up" | "move" | "wheel"; x: number; y: number; button: number; dir: -1 | 0 | 1 };

const KEYS: Record<string, string> = {
  "\x1b[A": "up",
  "\x1b[B": "down",
  "\x1b[C": "right",
  "\x1b[D": "left",
  "\x1bOA": "up",
  "\x1bOB": "down",
  "\x1b[5~": "pageup",
  "\x1b[6~": "pagedown",
  "\x1b[H": "home",
  "\x1b[F": "end",
  "\r": "enter",
  "\n": "enter",
  "\x1b": "esc",
  "\x03": "ctrl-c",
  "\x7f": "backspace",
  "\t": "tab",
  "\x04": "ctrl-d",
  "\x15": "ctrl-u",
};

/** Pure: split what the terminal sent into keys and mouse events. */
export function parseInput(data: string): Input[] {
  const out: Input[] = [];
  let i = 0;
  while (i < data.length) {
    const rest = data.slice(i);
    // Mouse, in SGR form: ESC [ < button ; column ; row, then M (press, move) or m (release).
    const m = rest.match(/^\x1b\[<(\d+);(\d+);(\d+)([Mm])/);
    if (m) {
      const b = Number(m[1]);
      const x = Number(m[2]) - 1;
      const y = Number(m[3]) - 1;
      if (b & 64) out.push({ type: "mouse", kind: "wheel", x, y, button: 0, dir: b & 1 ? 1 : -1 });
      else if (b & 32) out.push({ type: "mouse", kind: "move", x, y, button: b & 3, dir: 0 });
      else out.push({ type: "mouse", kind: m[4] === "M" ? "down" : "up", x, y, button: b & 3, dir: 0 });
      i += m[0].length;
      continue;
    }
    const seq = Object.keys(KEYS)
      .filter((k) => k.length > 1 && rest.startsWith(k))
      .sort((a, b) => b.length - a.length)[0];
    if (seq) {
      out.push({ type: "key", key: KEYS[seq] as string });
      i += seq.length;
      continue;
    }
    if (rest[0] === "\x1b" && rest.length > 1) {
      // An escape sequence we do not use. Skip it whole so its letters are not read as keys.
      const skip = rest.match(/^\x1b_[^\x1b]*(\x1b\\)?|^\x1b\][^\x07\x1b]*(\x07|\x1b\\)?|^\x1b(\[[0-9;?<>=]*[ -/]*[@-~]|O.|.)/);
      i += skip ? skip[0].length : 1;
      continue;
    }
    const ch = String.fromCodePoint(rest.codePointAt(0) as number);
    out.push({ type: "key", key: KEYS[ch] ?? ch });
    i += ch.length;
  }
  return out;
}

/**
 * Pure: how far the rows moved between two frames, and which rows of the old one to move.
 * `by` > 0 is up. null when moving would not save much.
 */
export function shiftOf(last: string[], next: string[]): { by: number; from: number; to: number } | null {
  let best: { by: number; from: number; to: number } | null = null;
  let most = 7;
  for (let k = 1; k <= next.length / 2; k++)
    for (const by of [k, -k]) {
      let run = 0;
      let kinds = 0; // blank rows match anything: a run has to hold different rows
      for (let y = 0; y <= next.length; y++) {
        if (y < next.length && next[y] !== undefined && next[y] === last[y + by]) {
          run++;
          if (next[y] !== next[y - 1]) kinds++;
          continue;
        }
        if (run > most && kinds > 3) {
          most = run;
          const a = y - run;
          best = { by, from: Math.min(a, a + by), to: Math.max(y - 1, y - 1 + by) };
        }
        run = kinds = 0;
      }
    }
  return best;
}

const FRAME = 16; // ms

/** What a terminal says about itself. */
export interface About {
  colors: TerminalColors;
  /** It shows pictures (kitty's graphics protocol, as Rex does). */
  pictures: boolean;
  /** One cell, in pixels. */
  cell: [width: number, height: number];
}

const cellOf = (got: string): [number, number] | null => {
  const m = got.match(/\x1b\[6;(\d+);(\d+)t/);
  return m && Number(m[1]) && Number(m[2]) ? [Number(m[2]), Number(m[1])] : null;
};

export class Terminal {
  cell: [width: number, height: number] = [8, 16];
  private last: string[] = [];
  private open = false;
  private waiting: (() => void) | null = null;
  private drewAt = 0;
  private paper = "\x1b[49m";
  private ink = "\x1b[39m";

  /** The colours to draw on and in where a row says nothing. null is the terminal's own. */
  base(paper: string | null, ink: string | null): void {
    const code = (hex: string, layer: number) => `\x1b[${layer};2;${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(";")}m`;
    this.paper = paper ? code(paper, 48) : "\x1b[49m";
    this.ink = ink ? code(ink, 38) : "\x1b[39m";
    this.last = []; // every row looks different now
  }

  private dress(row: string): string {
    return row.replaceAll("\x1b[0m", `\x1b[0m${this.paper}${this.ink}`).replaceAll("\x1b[49m", this.paper).replaceAll("\x1b[39m", this.ink);
  }

  /** Draw soon: at once after a rest, and at most once a frame while input pours in. */
  frame(render: () => void): void {
    const idle = !this.waiting;
    this.waiting = render;
    if (!idle) return;
    setTimeout(() => {
      const now = this.waiting;
      this.waiting = null;
      this.drewAt = Date.now();
      if (this.open) now?.();
    }, Math.max(0, this.drewAt + FRAME - Date.now()));
  }

  get size(): { w: number; h: number } {
    return { w: process.stdout.columns || 100, h: process.stdout.rows || 30 };
  }

  start(onInput: (e: Input) => void, onResize: () => void): void {
    this.open = true;
    process.once("exit", () => this.stop()); // a crash must not leave your terminal like this
    // Alternate screen, hidden cursor, mouse clicks, no wrapping, SGR coordinates.
    process.stdout.write("\x1b[?1049h\x1b[?7l\x1b[?25l\x1b[?1000h\x1b[?1006h");
    process.stdin.setRawMode?.(true);
    process.stdin.resume();
    process.stdin.on("data", (d: Buffer) => {
      const got = d.toString("utf8");
      const cell = cellOf(got);
      if (cell && String(cell) !== String(this.cell)) {
        this.cell = cell;
        onResize();
      }
      for (const e of parseInput(got)) onInput(e);
    });
    process.stdout.on("resize", () => {
      this.last = [];
      process.stdout.write("\x1b[16t"); // the cells may have another size now
      onResize();
    });
  }

  stop(): void {
    if (!this.open) return;
    this.open = false;
    process.stdout.write("\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?7h\x1b[?1049l");
    process.stdin.setRawMode?.(false);
    process.stdin.pause();
  }

  /**
   * Hand the terminal to another program (an editor), then take it back. The screen is
   * redrawn in full afterwards.
   */
  lend<T>(use: () => T): T {
    process.stdout.write("\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?7h\x1b[?1049l");
    process.stdin.setRawMode?.(false);
    process.stdin.pause();
    try {
      return use();
    } finally {
      process.stdout.write("\x1b[?1049h\x1b[?7l\x1b[?25l\x1b[?1000h\x1b[?1006h");
      process.stdin.setRawMode?.(true);
      process.stdin.resume();
      this.last = [];
    }
  }

  /**
   * Send a frame, one string per row. Rows that only moved are moved by the terminal, and rows
   * that stayed are left alone. Nothing is erased before it is drawn over, so nothing blinks.
   */
  draw(rows: string[]): void {
    const { w, h } = this.size;
    let out = "";
    const next = Array.from({ length: h }, (_, y) => rows[y] ?? "");
    const move = next.filter((r, y) => r !== this.last[y]).length > 8 ? shiftOf(this.last, next) : null;
    if (move) {
      const { by, from, to } = move;
      out += `\x1b[0m\x1b[${from + 1};${to + 1}r\x1b[${Math.abs(by)}${by > 0 ? "S" : "T"}\x1b[r`;
      const was = this.last.slice();
      for (let y = from; y <= to; y++) this.last[y] = y + by >= from && y + by <= to ? (was[y + by] as string) : "\0";
    }
    next.forEach((row, y) => {
      if (row === this.last[y]) return;
      // Erasing to the end from the last column would take the last letter with it.
      out += `\x1b[${y + 1};1H${this.dress(`\x1b[0m${row}${Bun.stringWidth(row) < w ? "\x1b[0m\x1b[K" : ""}`)}`;
      this.last[y] = row;
    });
    // Shown all at once, so a fast scroll does not tear.
    if (out) process.stdout.write(`\x1b[?2026h${out}\x1b[?2026l`);
  }

  /** Ask the terminal about itself. Once, before start(). Dark and without pictures when it does not say. */
  static async ask(): Promise<About> {
    let got = "";
    let listen = (_: Buffer) => {};
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
      process.stdin.resume();
      await new Promise<void>((done) => {
        const timer = setTimeout(done, 150);
        const read = (d: Buffer) => {
          got += d.toString("latin1");
          // Every terminal answers the last question, so nothing more comes after that.
          if (!/\x1b\[\?[\d;]*c/.test(got)) return;
          clearTimeout(timer);
          done();
        };
        listen = read;
        process.stdin.on("data", read);
        process.stdout.write(`\x1b]10;?\x07\x1b]11;?\x07${[1, 2, 4, 5].map((n) => `\x1b]4;${n};?\x07`).join("")}\x1b[16t\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\\x1b[c`);
      });
      process.stdin.off("data", listen);
    }
    return { colors: readColors(got), pictures: got.includes("\x1b_Gi=31;OK"), cell: cellOf(got) ?? [8, 16] };
  }
}

/** Pure: what a terminal answered about its colours. */
export function readColors(got: string): TerminalColors {
  const of = (what: string) => {
    const m = got.match(new RegExp(`\\x1b\\]${what};rgba?:([0-9a-f]+)/([0-9a-f]+)/([0-9a-f]+)`, "i"));
    return m ? "#" + m.slice(1, 4).map((x) => (x.length < 2 ? x + x : x.slice(0, 2)).toLowerCase()).join("") : undefined;
  };
  const back = of("11") ?? "#0d1117";
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(back.slice(i, i + 2), 16)) as [number, number, number];
  const dark = 0.299 * r + 0.587 * g + 0.114 * b < 128;
  return { dark, background: back, text: of("10") ?? (dark ? "#e6edf3" : "#1f2328"), red: of("4;1"), green: of("4;2"), blue: of("4;4"), magenta: of("4;5") };
}
