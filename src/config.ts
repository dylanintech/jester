// jester's options: ~/.config/jester/config.toml, over these defaults. `o` in jester changes
// single lines of that file (setLine), so whatever else is written in it stays as it is.

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { COLORS, THEMES, type Palette } from "./theme.ts";

export interface Config {
  theme: string;
  /** A bat theme, or "auto": the one that goes with the theme. */
  syntax: string;
  background: "terminal" | "theme";
  layout: "unified" | "split";
  /** Unchanged lines around each change. */
  context: number;
  /** The diff's share of the split, in percent. */
  width: number;
  /** The logo, and the tent around the sessions. */
  stickers: "on" | "off";
  /** Colours over the theme's. */
  colors: Partial<Palette>;
  /**
   * Folders jester never reads: left out of every snapshot and every diff. `~` is your home
   * folder.
   */
  never: string[];
  /** Folders that were renamed. Old transcripts still name the old path. */
  moved: { from: string; to: string }[];
  /** What is wrong with the file, in a line. "" when nothing is. */
  problem: string;
}

export const ROOT = resolve(import.meta.dir, "..");
export const BIN = join(ROOT, "bin/jester");
export const STATE_DIR = process.env.JESTER_STATE ?? join(homedir(), ".local/state/jester");
export const CONFIG_PATH = process.env.JESTER_CONFIG ?? join(homedir(), ".config/jester/config.toml");
export const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");

const DEFAULTS: Config = {
  theme: "github",
  syntax: "auto",
  background: "terminal",
  layout: "unified",
  context: 3,
  width: 50,
  stickers: "on",
  colors: {},
  never: [],
  moved: [],
  problem: "",
};

export type Key = "theme" | "syntax" | "background" | "layout" | "context" | "width" | "stickers";

/** The settings `o` shows, in order. `values` are what ← and → go through. */
export const SETTINGS: { key: Key; help: string; values: (string | number)[]; range?: [number, number] }[] = [
  { key: "theme", help: "the colours. `terminal` takes your terminal's own", values: Object.keys(THEMES) },
  { key: "syntax", help: "the code's colours: any theme `bat --list-themes` names. `auto` goes with the theme", values: ["auto"] },
  { key: "background", help: "`terminal` keeps your terminal's background, `theme` paints the theme's", values: ["terminal", "theme"] },
  { key: "layout", help: "`split` puts before and after side by side", values: ["unified", "split"] },
  { key: "context", help: "unchanged lines around each change", values: [0, 1, 3, 5, 10, 25], range: [0, 1000] },
  { key: "width", help: "the diff's share of the split, in percent, when it opens", values: [30, 40, 50, 60, 70], range: [10, 90] },
  { key: "stickers", help: "the logo, and the tent around the sessions. `off` gives their room to the list", values: ["on", "off"] },
];

/** The file as it is before anything is changed: every setting, switched off, at its default. */
export const TEMPLATE = `# jester's options. Press \`o\` in jester to change them there, or edit them here: what is
# open follows when you save. A line that starts with # is off, and shows the default.

${SETTINGS.map((s) => `# ${s.key}: ${s.help}${s.values.length > 1 && !s.range ? `\n# (${s.values.join(", ")})` : ""}\n# ${s.key} = ${JSON.stringify(DEFAULTS[s.key])}\n`).join("\n")}
# never: folders jester does not read. They are in no diff and no snapshot.
# never = ["~/private", "~/work/secret"]

# Your own colours, over the theme's. Change green or red and the tints of added and removed
# lines follow, unless you set those too:
# ${COLORS.slice(0, 7).join(", ")},
# ${COLORS.slice(7, 11).join(", ")},
# ${COLORS.slice(11).join(", ")}
[colors]
# accent = "#d2a8ff"

# A folder you renamed. Old sessions still name the old path. Repeat it for each one.
# [[moved]]
# from = "/old/path"
# to = "/new/path"
`;

/** Pure: the settings in a file's text. What cannot be used keeps its default, and `problem` says so. */
export function parseConfig(text: string): Config {
  const c: Config = { ...DEFAULTS, colors: {} };
  let t: Record<string, unknown>;
  try {
    t = Bun.TOML.parse(text) as Record<string, unknown>;
  } catch (e) {
    const first = ((e as AggregateError).errors?.[0] ?? e) as { message: string; position?: { line: number } };
    // Folders not to be read are kept out even then: every string that could be one.
    const list = text.match(/^\s*never\s*=\s*\[([^\]]*)/m)?.[1] ?? "";
    const named = [...list.matchAll(/"([^"\n]+)"|'([^'\n]+)'/g)].map((m) => (m[1] ?? m[2]) as string);
    return { ...c, never: [...new Set([...named, ...DEFAULTS.never])], problem: `config.toml${first.position ? ` line ${first.position.line}` : ""}: ${first.message}` };
  }
  const wrong = (what: string) => (c.problem ||= `config.toml: ${what}`);
  for (const [k, v] of Object.entries(t)) {
    const s = SETTINGS.find((x) => x.key === k);
    if (s) {
      const ok = s.range ? Number.isInteger(v) && (v as number) >= s.range[0] && (v as number) <= s.range[1] : typeof v === "string" && (k === "syntax" || s.values.includes(v));
      if (ok) Object.assign(c, { [k]: v });
      else wrong(`${k} cannot be ${JSON.stringify(v)}`);
    } else if (k === "never") {
      if (Array.isArray(v) && v.every((x) => typeof x === "string")) c.never = v;
      else {
        c.never = [...new Set([...DEFAULTS.never, ...[v].flat().filter((x) => typeof x === "string")])];
        wrong("never is a list of folders");
      }
    } else if (k === "moved") {
      if (Array.isArray(v) && v.every((x) => typeof x?.from === "string" && typeof x?.to === "string")) c.moved = v;
      else wrong("each [[moved]] has a from and a to");
    } else if (k === "colors") {
      for (const [name, hex] of Object.entries((v ?? {}) as Record<string, unknown>))
        if (!(COLORS as string[]).includes(name)) wrong(`there is no colour ${name}`);
        else if (typeof hex !== "string" || !/^#[0-9a-f]{6}$/i.test(hex)) wrong(`${name} is a colour like "#d2a8ff"`);
        else c.colors[name as keyof Palette] = hex;
    } else wrong(`there is no option ${k}`);
  }
  return c;
}

const read = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
};

export function loadConfig(path = CONFIG_PATH): Config {
  try {
    return parseConfig(read(path) ?? "");
  } catch (e) {
    // It may name folders not to be read: until it can be read itself, nothing is.
    return { ...DEFAULTS, never: ["/"], problem: `${tilde(path)}: ${(e as Error).message}` };
  }
}

/** Pure: a file's text with one setting changed. Its comments and the rest stay as they are. */
export function setLine(text: string, key: Key, value: string | number): string {
  const lines = text.split("\n");
  const table = lines.findIndex((l) => /^\s*\[/.test(l));
  const end = table < 0 ? lines.length : table; // below that, a name belongs to a table
  const at = (re: RegExp) => lines.slice(0, end).findIndex((l) => re.test(l));
  const on = at(new RegExp(`^\\s*${key}\\s*=`));
  const i = on >= 0 ? on : at(new RegExp(`^#\\s*${key}\\s*=`));
  const now = `${key} = ${JSON.stringify(value)}`;
  if (i < 0) lines.splice(table < 0 && lines[end - 1] === "" ? end - 1 : end, 0, now, ...(table < 0 ? [] : [""]));
  else lines[i] = now + ((lines[i] as string).match(/=\s*(?:"[^"]*"|'[^']*'|[^#\s]*)(\s+#.*)$/)?.[1] ?? "");
  return lines.join("\n");
}

/** Write the file with everything in it switched off, when there is none. */
export function ensureConfig(path = CONFIG_PATH): void {
  if (existsSync(path)) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, TEMPLATE);
}

/** Change one setting in the file. Returns what went wrong, or "". */
export function saveSetting(key: Key, value: string | number, path = CONFIG_PATH): string {
  try {
    ensureConfig(path);
    const next = setLine(readFileSync(path, "utf8"), key, value);
    // Never a write that does not read back as asked: a file that is broken is yours to fix.
    const got = parseConfig(next);
    if (got[key] !== value) return got.problem || `could not change ${key}`;
    writeFileSync(path, next);
    return "";
  } catch (e) {
    return (e as Error).message;
  }
}

/** `never`, with ~ expanded and links resolved, so it can be compared with real paths. */
export function neverPaths(cfg: Pick<Config, "never">): string[] {
  return cfg.never.map((p) => {
    const abs = p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : resolve(p);
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  });
}

/** Is this path one jester must not read: inside a `never` folder? */
export function forbidden(path: string, never: string[]): boolean {
  return never.some((n) => n === "/" || path === n || path.startsWith(n + "/"));
}

export function tilde(path: string): string {
  const home = homedir();
  return path === home ? "~" : path.startsWith(home + "/") ? "~" + path.slice(home.length) : path;
}
