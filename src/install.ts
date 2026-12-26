// `jester install`: the mod that gives Claude Code /jester (a link in its skills folder), and
// the hooks that record each turn (entries in its settings).
//
//   "hooks": {
//     "UserPromptSubmit": [ { "hooks": [ { "type": "command", "command": "… jester rec …" } ] } ],
//     …
//   }
//
// Other hooks in the file are left as they are. jester's own are found by the words
// "jester" and " rec" in their command, so installing twice changes nothing.

import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BIN, CLAUDE_DIR, ROOT, STATE_DIR, tilde } from "./config.ts";

type Json = Record<string, unknown>;

/** Each hook jester needs, and the tools it is limited to. */
export const EVENTS: [string, string | null][] = [
  ["SessionStart", null],
  ["UserPromptSubmit", null],
  ["PreToolUse", "Edit|Write|MultiEdit|NotebookEdit"],
  ["Stop", null],
  ["SessionEnd", null],
];

/** Quiet whatever happens: a UserPromptSubmit hook's output would reach the agent. */
export function hookCommand(bin = BIN): string {
  return `/bin/sh -c '"${bin}" rec >/dev/null 2>&1 || true'`;
}

const isMine = (h: unknown) => typeof (h as Json)?.command === "string" && /jester/.test((h as Json).command as string) && / rec\b/.test((h as Json).command as string);

/** Pure: the settings with every jester hook taken out. Empty groups and events go too. */
export function withoutHooks(settings: Json): Json {
  const hooks = { ...((settings.hooks ?? {}) as Record<string, Json[]>) };
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = groups
      .map((g) => ({ ...g, hooks: Array.isArray(g.hooks) ? (g.hooks as unknown[]).filter((h) => !isMine(h)) : g.hooks }))
      .filter((g) => !Array.isArray(g.hooks) || (g.hooks as unknown[]).length > 0);
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  const out = { ...settings, hooks };
  if (!Object.keys(hooks).length) delete (out as Json).hooks;
  return out;
}

/** Pure: the settings with jester's hooks in, once each. */
export function withHooks(settings: Json, command = hookCommand()): Json {
  const out = withoutHooks(settings);
  const hooks = { ...((out.hooks ?? {}) as Record<string, Json[]>) };
  for (const [event, matcher] of EVENTS) {
    const group: Json = { ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command, timeout: 10 }] };
    hooks[event] = [...(hooks[event] ?? []), group];
  }
  return { ...out, hooks };
}

/** Which of jester's hooks are in the settings. */
export function installed(settings: Json): string[] {
  const hooks = (settings.hooks ?? {}) as Record<string, Json[]>;
  return EVENTS.map(([e]) => e).filter((e) => (hooks[e] ?? []).some((g) => Array.isArray(g.hooks) && (g.hooks as unknown[]).some(isMine)));
}

function settingsPath(dir = CLAUDE_DIR): string {
  return join(dir, "settings.json");
}

function readSettings(path = settingsPath()): Json {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8");
  try {
    const got: unknown = text.trim() ? JSON.parse(text) : {};
    if (got && typeof got === "object" && !Array.isArray(got)) return got as Json;
  } catch {
    /* said below */
  }
  throw new Error(`${path} is not valid JSON. Nothing was changed`);
}

/** Write the settings, keeping a copy of how they were before jester's first change. */
export function writeSettings(next: Json, path = settingsPath()): void {
  const backup = `${path}.before-jester`;
  if (existsSync(path) && !existsSync(backup)) copyFileSync(path, backup);
  mkdirSync(dirname(path), { recursive: true });
  // All or nothing, and through a link when it is one (dotfiles): never half a file.
  const real = existsSync(path) ? realpathSync(path) : path;
  const tmp = `${real}.jester-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { mode: existsSync(real) ? statSync(real).mode & 0o777 : 0o600 });
  renameSync(tmp, real);
}

/** Claude Code loads a mod it finds in its skills folder, in every session. */
const MOD = join(ROOT, "mod");
const link = (dir = CLAUDE_DIR) => join(dir, "skills", "jester");

export function modInstalled(): boolean {
  try {
    return realpathSync(link()) === realpathSync(MOD);
  } catch {
    return false;
  }
}

export function install(): string {
  const none = ["git", "bat", "rex", "claude"].filter((c) => !Bun.which(c));
  if (/['"\\$`]/.test(BIN)) throw new Error(`the hooks cannot name ${BIN}: move jester to a folder without quotes in its path`);
  const settings = readSettings();
  if (installed(settings).length < EVENTS.length) writeSettings(withHooks(settings));
  if (!modInstalled()) {
    if (lstatSync(link(), { throwIfNoEntry: false })) throw new Error(`${link()} is already there, and is not jester's`);
    mkdirSync(join(CLAUDE_DIR, "skills"), { recursive: true });
    symlinkSync(MOD, link());
  }
  return "Installed. /jester works in every Claude Code session you start from now on, and their turns are recorded." + (none.length ? `\nNot found, and needed: ${none.join(", ")}.` : "");
}

export function uninstall(): string {
  const settings = readSettings();
  if (installed(settings).length) writeSettings(withoutHooks(settings));
  if (modInstalled()) unlinkSync(link());
  return `Taken out of Claude Code. What was recorded is still in ${tilde(STATE_DIR)}: delete that folder to be rid of it.`;
}
