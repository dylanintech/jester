import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, parseConfig, saveSetting, setLine, SETTINGS, TEMPLATE } from "../src/config.ts";
import { readColors, Terminal } from "../src/term.ts";
import { Settings } from "../src/settings.ts";
import { circus, colorsOf, THEMES, type TerminalColors } from "../src/theme.ts";
import { temp } from "./helpers.ts";

const mine = parseConfig("").never;

describe("the settings file", () => {
  test("the one jester writes says what no file says", () => {
    expect(parseConfig(TEMPLATE)).toEqual(parseConfig(""));
    // Every line it has switched off is one that works.
    const on = TEMPLATE.replace(/^# (?=\w+ = |\[\[)/gm, "");
    expect(parseConfig(on)).toEqual({ ...parseConfig(""), never: ["~/private", "~/work/secret"], colors: { accent: "#d2a8ff" }, moved: [{ from: "/old/path", to: "/new/path" }] });
  });

  test("what cannot be used is said, and the rest still counts", () => {
    expect(parseConfig('theme = "nrd"\ncontext = 5')).toMatchObject({ theme: "github", context: 5, problem: 'config.toml: theme cannot be "nrd"' });
    expect(parseConfig('[colors]\nacent = "#ffffff"\nred = "#ff0000"')).toMatchObject({ colors: { red: "#ff0000" }, problem: "config.toml: there is no colour acent" });
    expect(parseConfig("width = 95").width).toBe(50);
  });

  test("folders not to be read are kept out of a broken file too", () => {
    const broken = parseConfig('never = [\n  "~/secret", # mine\n  "/x"\n]\ntheme = "nord');
    expect(broken.problem).toStartWith("config.toml line 5: ");
    expect(broken.never).toEqual(["~/secret", "/x", ...mine]);
    expect(parseConfig('never = ["~/secret"\ntheme = "nord"').never).toContain("~/secret");
    expect(parseConfig('never = "~/secret"').never).toEqual([...mine, "~/secret"]);
    expect(parseConfig('never = ["/x"]').never).toEqual(["/x"]);
  });

  test("one setting changes one line", () => {
    const text = '# mine\ntheme = "nord"   # cold\n\n[colors]\n# context = 9\naccent = "#ffffff"\n';
    expect(setLine(text, "theme", "one")).toBe(text.replace('"nord"', '"one"'));
    expect(parseConfig(setLine(text, "context", 5))).toMatchObject({ context: 5, theme: "nord", colors: { accent: "#ffffff" } });
    expect(setLine("", "context", 5)).toBe("context = 5\n");
    const changed = setLine(TEMPLATE, "layout", "split");
    expect(changed.split("\n").filter((l, i) => l !== TEMPLATE.split("\n")[i])).toEqual(['layout = "split"']);
  });

  test("a broken file is not written to", () => {
    const path = join(temp("config"), "sub", "config.toml");
    expect(saveSetting("theme", "nord", path)).toBe("");
    expect(loadConfig(path).theme).toBe("nord");
    writeFileSync(path, 'theme = "x\n');
    expect(saveSetting("context", 5, path)).toContain("line 1");
    expect(readFileSync(path, "utf8")).toBe('theme = "x\n');
  });
});

test("the panel changes the file, and the screen follows the file", () => {
  const path = join(temp("panel"), "config.toml");
  const s = new Settings(new Terminal(), readColors(""), path);
  s.at = 0;
  s.key("right");
  expect([s.poll(), s.cfg.theme, s.poll()]).toEqual([true, "terminal", false]);
  s.key("left");
  s.poll();
  s.key("left"); // round to the last
  s.poll();
  expect(s.cfg.theme).toBe(Object.keys(THEMES).at(-1) as string);
  writeFileSync(path, "context = 4\n"); // by hand, and not one of the panel's own
  s.poll();
  s.at = SETTINGS.findIndex((x) => x.key === "context");
  s.key("right");
  s.poll();
  expect(s.cfg.context).toBe(5);
  for (const r of s.rows(70)) expect(Bun.stringWidth(r)).toBe(70);
  s.key("o");
  expect(s.at).toBeNull();
});

describe("colours", () => {
  const night = readColors("\x1b]11;rgb:1313/1313/1313\x07\x1b]10;rgb:b4b4/b4b4/b4b4\x07\x1b]4;1;rgb:b4b4/b4b4/b4b4\x07\x1b]4;2;rgb:00/ff/00\x07\x1b[?62c");
  const day: TerminalColors = { dark: false, background: "#ffffff", text: "#000000" };
  const of = (cfg: object, t = night) => colorsOf({ theme: "github", syntax: "auto", background: "terminal", colors: {}, ...cfg }, t);

  test("what the terminal answers", () => expect(night).toEqual({ dark: true, background: "#131313", text: "#b4b4b4", red: "#b4b4b4", green: "#00ff00", blue: undefined, magenta: undefined }));

  test("a theme leaves the background alone, unless asked, or unreadable on it", () => {
    expect(of({ theme: "nord" }).paper).toBeNull();
    expect(of({ theme: "nord", background: "theme" }).paper).toBe("#2e3440");
    expect(of({ theme: "nord" }, day).paper).toBe("#2e3440");
    expect(of({ theme: "gruvbox" }, day)).toMatchObject({ paper: null, syntax: "gruvbox-light" });
    expect(of({ theme: "terminal", background: "theme" }).paper).toBeNull();
  });

  test("the terminal's own colours, but a diff's red and green are never greys", () => {
    expect(of({ theme: "terminal" })).toMatchObject({ syntax: "ansi", p: { background: "#131313", text: "#b4b4b4", green: "#00ff00", red: "#f85149" } });
  });

  test("the tent's white and red can be read on any theme's background", () => {
    const light = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * ([0.2126, 0.7152, 0.0722][i] as number), 0);
    const contrast = (a: string, b: string) => (Math.max(light(a), light(b)) + 0.05) / (Math.min(light(a), light(b)) + 0.05);
    for (const theme of Object.keys(THEMES))
      for (const t of [night, day]) {
        const p = circus(of({ theme, background: "theme" }, t).p);
        for (const under of [p.background, p.header]) {
          expect(contrast(p.text, under)).toBeGreaterThan(7);
          expect(contrast(p.dim, under)).toBeGreaterThan(3.5);
          expect(contrast(p.accent, under)).toBeGreaterThan(3);
        }
      }
  });

  test("your colours go over the theme's, and their tints follow", () => {
    expect(of({}).p.added).toBe("#12261e");
    const { p } = of({ colors: { green: "#0000ff", removed: "#123456" } });
    expect(p).toMatchObject({ green: "#0000ff", added: "#11112f", removed: "#123456", header: "#21262d" });
    expect(of({ syntax: "Dracula" }).syntax).toBe("Dracula");
  });
});
