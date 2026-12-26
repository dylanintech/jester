// The options as both screens use them: the file read, its colours worked out, and the panel
// that `o` opens. The panel only ever changes the file; the screens follow the file.

import { statSync } from "node:fs";
import { CONFIG_PATH, ensureConfig, loadConfig, saveSetting, SETTINGS, tilde, type Config } from "./config.ts";
import { color, paint } from "./diff.ts";
import type { Terminal } from "./term.ts";
import { colorsOf, type Colors, type TerminalColors } from "./theme.ts";

const NAME = 12;

export class Settings {
  cfg: Config;
  colors: Colors;
  /** The row the panel is on. null when it is closed. */
  at: number | null = null;
  private wrong = "";
  private seen: number;
  private syntaxes: string[] | null = null;

  constructor(
    private term: Terminal,
    private own: TerminalColors,
    private path = CONFIG_PATH,
  ) {
    this.seen = this.stamp();
    this.cfg = loadConfig(path);
    this.colors = this.work();
  }

  private stamp(): number {
    return statSync(this.path, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  }

  private work(): Colors {
    const c = colorsOf(this.cfg, this.own);
    this.term.base(c.paper, c.ink);
    return c;
  }

  /** Look at the file again. True when it changed. */
  poll(): boolean {
    const now = this.stamp();
    if (now === this.seen) return false;
    this.seen = now;
    this.cfg = loadConfig(this.path);
    this.colors = this.work();
    this.wrong = "";
    return true;
  }

  private values(i: number): (string | number)[] {
    const s = SETTINGS[i] as (typeof SETTINGS)[number];
    const now = this.cfg[s.key];
    if (s.key === "syntax") {
      this.syntaxes ??= Bun.spawnSync(["sh", "-c", "bat --list-themes --color=never"], { stderr: "ignore" }).stdout.toString().split("\n").map((l) => l.replace(/ \(default.*\)$/, "").trim()).filter(Boolean);
      return [...new Set(["auto", ...this.syntaxes, now])];
    }
    // A number written by hand has its place among the others.
    return s.range ? [...new Set([...s.values, now])].sort((a, b) => Number(a) - Number(b)) : s.values;
  }

  private change(by: 1 | -1): void {
    const s = SETTINGS[this.at ?? 0] as (typeof SETTINGS)[number];
    const all = this.values(this.at ?? 0);
    const next = all[(all.indexOf(this.cfg[s.key]) + by + all.length) % all.length] as string | number;
    this.wrong = saveSetting(s.key, next, this.path);
  }

  /** What a key does while the panel is open. Look at the file (poll) after it. */
  key(k: string): void {
    if (this.at === null) return;
    if (k === "j" || k === "down") this.at = Math.min(SETTINGS.length - 1, this.at + 1);
    else if (k === "k" || k === "up") this.at = Math.max(0, this.at - 1);
    else if (k === "l" || k === "right" || k === "enter" || k === " ") this.change(1);
    else if (k === "h" || k === "left") this.change(-1);
    else if (k === "e") this.edit();
    else if (k === "o" || k === "q" || k === "esc") this.at = null;
  }

  /** A click on one of the panel's rows: at a value's left end is back, anywhere else is on. */
  click(row: number, x: number): void {
    if (row < 1 || row > SETTINGS.length) return;
    this.at = row - 1;
    if (x >= NAME) this.change(x < NAME + 3 ? -1 : 1);
  }

  /** The file, in your editor. */
  private edit(): void {
    ensureConfig(this.path);
    const editor = process.env.VISUAL || process.env.EDITOR || (Bun.which("nvim") ?? "vi");
    const r = this.term.lend(() => Bun.spawnSync(["sh", "-c", `${editor} "$1"`, "sh", this.path], { stdio: ["inherit", "inherit", "inherit"] }));
    this.wrong = r.exitCode ? `${editor} ended with code ${r.exitCode}.` : "";
  }

  /** What to press, and what it does. */
  readonly keys = [["← →", "change"], ["e", "edit the file"], ["o", "close"]] as const;

  /** The panel, `width` wide: a title, a row for each setting, what the one it is on does. */
  rows(width: number, p = this.colors.p): string[] {
    const { syntax } = this.colors;
    const line = (text: string, bg: string | null = null) => paint(text, width, bg)[0] as string;
    const wrong = this.wrong || this.cfg.problem;
    const file = tilde(this.path);
    const out = [line(` \x1b[1moptions\x1b[22m${color(p.dim, `${file} `.padStart(Math.max(file.length + 3, width - 8)))}`)];
    SETTINGS.forEach((s, i) => {
      const on = i === this.at;
      const value = String(this.cfg[s.key]);
      const also = s.key === "syntax" && value === "auto" ? color(p.dim, `  ${syntax === "dark" || syntax === "light" ? "bat's default" : syntax}`) : s.key === "theme" && Object.keys(this.cfg.colors).length ? color(p.dim, "  and your [colors]") : "";
      const arrow = (a: string) => color(on ? p.accent : p.dim, a);
      out.push(line(` ${s.key.padEnd(NAME - 1)}${arrow("‹")} ${on ? `\x1b[1m${value}\x1b[22m` : value} ${arrow("›")}${also}`, on ? p.header : null));
    });
    out.push(line(wrong ? color(p.red, ` ${wrong}`) : color(p.dim, ` ${SETTINGS[this.at ?? 0]?.help.replaceAll("`", "")}`)));
    out.push(color(p.border, "─".repeat(width)));
    return out;
  }
}
