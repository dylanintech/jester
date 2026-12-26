// Colours. A theme names a few, the tints behind a diff are mixed from those, and `[colors]` in
// the config goes over both.

/** What the terminal says its own colours are. */
export interface TerminalColors {
  dark: boolean;
  background: string;
  text: string;
  red?: string;
  green?: string;
  blue?: string;
  magenta?: string;
}

interface Base {
  background: string;
  text: string;
  dim: string;
  accent: string;
  green: string;
  red: string;
  blue: string;
}

/** Each tint: how much of which colour goes over the background. */
const TINTS = {
  border: ["text", 0.22],
  header: ["text", 0.09],
  hunk: ["blue", 0.1],
  hunk_number: ["blue", 0.24],
  added: ["green", 0.12],
  added_word: ["green", 0.32],
  added_number: ["green", 0.22],
  removed: ["red", 0.12],
  removed_word: ["red", 0.34],
  removed_number: ["red", 0.22],
} as const satisfies Record<string, [keyof Base, number]>;

export type Palette = Base & Record<keyof typeof TINTS, string>;
type Shade = Base & Partial<Palette> & { /** The bat theme that goes with it. */ syntax: string };

const shade = (background: string, text: string, dim: string, accent: string, green: string, red: string, blue: string, syntax: string): Shade => ({ background, text, dim, accent, green, red, blue, syntax });

/** A theme with one shade paints its own background on a terminal of the other. */
export const THEMES: Record<string, { dark?: Shade; light?: Shade }> = {
  github: {
    dark: {
      ...shade("#0d1117", "#e6edf3", "#7d8590", "#d2a8ff", "#3fb950", "#f85149", "#58a6ff", "dark"),
      ...{ border: "#3d444d", header: "#21262d", hunk: "#121d2f", hunk_number: "#0c2d6b" },
      ...{ added: "#12261e", added_word: "#1d572d", added_number: "#1c4428", removed: "#25171c", removed_word: "#6b2a2b", removed_number: "#542426" },
    },
    light: {
      ...shade("#ffffff", "#1f2328", "#656d76", "#8250df", "#1a7f37", "#cf222e", "#0969da", "light"),
      ...{ border: "#c4ccd4", header: "#eaeef2", hunk: "#ddf4ff", hunk_number: "#b6e3ff" },
      ...{ added: "#e6ffec", added_word: "#abf2bc", added_number: "#ccffd8", removed: "#ffebe9", removed_word: "#ffc0c0", removed_number: "#ffd7d5" },
    },
  },
  terminal: {}, // the terminal's own colours
  catppuccin: {
    dark: shade("#1e1e2e", "#cdd6f4", "#7f849c", "#cba6f7", "#a6e3a1", "#f38ba8", "#89b4fa", "Catppuccin Mocha"),
    light: shade("#eff1f5", "#4c4f69", "#7c7f93", "#8839ef", "#40a02b", "#d20f39", "#1e66f5", "Catppuccin Latte"),
  },
  dracula: { dark: shade("#282a36", "#f8f8f2", "#7f8bb8", "#ff79c6", "#50fa7b", "#ff5555", "#8be9fd", "Dracula") },
  gruvbox: {
    dark: shade("#282828", "#ebdbb2", "#928374", "#fe8019", "#b8bb26", "#fb4934", "#83a598", "gruvbox-dark"),
    light: shade("#fbf1c7", "#3c3836", "#7c6f64", "#af3a03", "#79740e", "#9d0006", "#076678", "gruvbox-light"),
  },
  monokai: { dark: shade("#272822", "#f8f8f2", "#88846f", "#ae81ff", "#a6e22e", "#f92672", "#66d9ef", "Monokai Extended") },
  nord: { dark: shade("#2e3440", "#d8dee9", "#7b88a1", "#88c0d0", "#a3be8c", "#bf616a", "#81a1c1", "Nord") },
  one: {
    dark: shade("#282c34", "#abb2bf", "#7f848e", "#c678dd", "#98c379", "#e06c75", "#61afef", "OneHalfDark"),
    light: shade("#fafafa", "#383a42", "#8a8b92", "#a626a4", "#50a14f", "#e45649", "#4078f2", "OneHalfLight"),
  },
  solarized: {
    dark: shade("#002b36", "#93a1a1", "#657b83", "#b58900", "#859900", "#dc322f", "#268bd2", "Solarized (dark)"),
    light: shade("#fdf6e3", "#586e75", "#839496", "#b58900", "#859900", "#dc322f", "#268bd2", "Solarized (light)"),
  },
};

export const COLORS = ["background", "text", "dim", "accent", "green", "red", "blue", ...Object.keys(TINTS)] as (keyof Palette)[];

const parts = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];

/** Pure: `amount` of one colour over another. */
export function mix(under: string, over: string, amount: number): string {
  const [a, b] = [parts(under), parts(over)];
  return "#" + a.map((v, i) => Math.round(v + ((b[i] as number) - v) * amount).toString(16).padStart(2, "0")).join("");
}

/** Pure: a palette in the tent's white and red, for what is written inside and under it. */
export function circus(p: Palette): Palette {
  const [r, g, b] = parts(p.background);
  const dark = 0.299 * r + 0.587 * g + 0.114 * b < 128;
  return dark
    ? { ...p, text: "#fff8f0", dim: "#e39a98", accent: "#ff5c5c", border: "#a3242b", header: "#6a0f16", green: "#ffffff", red: "#ff5c5c" }
    : { ...p, text: "#3a0a0d", dim: "#a04448", accent: "#c1121f", border: "#d98a8d", header: "#f8d4d2", green: "#7a0d14", red: "#c1121f" };
}

const grey = (hex: string) => Math.max(...parts(hex)) - Math.min(...parts(hex)) < 24;

/** The terminal's own colours as a theme. Where its red or green is a grey, a diff needs GitHub's. */
function own(t: TerminalColors): Shade {
  const { green, red, blue, accent } = THEMES.github?.[t.dark ? "dark" : "light"] as Shade;
  const hue = (c: string | undefined, instead: string) => (c && !grey(c) ? c : instead);
  return shade(t.background, t.text, mix(t.background, t.text, 0.55), t.magenta ?? accent, hue(t.green, green), hue(t.red, red), t.blue ?? blue, "ansi");
}

export interface Colors {
  p: Palette;
  /** The bat theme for the code. */
  syntax: string;
  /** What to draw on and in where nothing else is said. null leaves it to the terminal. */
  paper: string | null;
  ink: string | null;
}

/** Pure: every colour, from the settings and the terminal's own. */
export function colorsOf(cfg: { theme: string; syntax: string; background: string; colors: Partial<Palette> }, t: TerminalColors): Colors {
  const theme = THEMES[cfg.theme] as { dark?: Shade; light?: Shade };
  const fits = theme[t.dark ? "dark" : "light"];
  const s = fits ?? theme.dark ?? theme.light ?? own(t);
  const mine = cfg.colors;
  // Another shade than the terminal's cannot be read on the terminal's background.
  const painted = cfg.theme !== "terminal" && (cfg.background === "theme" || !fits);
  const paper = mine.background ?? (painted ? s.background : null);
  const ink = mine.text ?? (painted ? s.text : null);
  const base: Base = { ...s, ...mine, background: paper ?? t.background, text: ink ?? t.text };
  const tints = Object.entries(TINTS).map(([k, [from, amount]]) => {
    const key = k as keyof typeof TINTS;
    return [key, mine[key] ?? (mine[from] ? null : s[key]) ?? mix(base.background, base[from], amount)];
  });
  return { p: { ...base, ...Object.fromEntries(tints) }, syntax: cfg.syntax !== "auto" ? cfg.syntax : process.env.BAT_THEME || s.syntax, paper, ink };
}
