// What jester asks of Rex: a split beside a pane, focus, one key press, what a pane's program
// says it is doing. And the small files
// through which the diff pane and the mod inside Claude Code talk to each other, by session:
//
//   view/<session>.json   mod ──► diff    the rows on screen
//   view/<session>.step   mod ──► diff    ← or → was pressed on an empty prompt
//   view/<session>.goto   diff ──► mod    the row to scroll to, read when the key arrives
//   view/<session>.diff   the diff pane that is open: its process, and the pane it is beside

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BIN, loadConfig, STATE_DIR } from "./config.ts";

export const VIEW = join(STATE_DIR, "view");
/** The key that tells the mod to scroll. Nothing in Claude Code is bound to it. */
export const KEY = "shift+f12";

export interface View {
  /** Rows of the transcript on screen, newest report first: how many lines, and the report's number. */
  rows: Record<string, [lines: number, report: number]>;
  /** The transcript is at its end. */
  bottom: boolean;
  /** The row last asked for, when the transcript no longer has it. */
  missing?: string;
}

export const viewPath = (session: string, ext: "json" | "step" | "goto" | "diff") => join(VIEW, `${session}.${ext}`);

export function readView(session: string): View | null {
  try {
    return JSON.parse(readFileSync(viewPath(session, "json"), "utf8"));
  } catch {
    return null; // none yet, or half written: the next look has it
  }
}

function rex(args: string[]): { ok: boolean; out: string } {
  try {
    const p = Bun.spawnSync(["rex", ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    return { ok: p.exitCode === 0, out: (p.exitCode === 0 ? p.stdout : p.stderr).toString().trim() };
  } catch {
    return { ok: false, out: "rex is not installed" };
  }
}

/**
 * Scroll the Claude Code in `block` to a row, or to `instead` when that one is gone. With no
 * row, only ask it to say what is on screen.
 */
export function scrollTo(block: string, session: string, row: string, instead = ""): void {
  mkdirSync(VIEW, { recursive: true });
  writeFileSync(viewPath(session, "goto"), `${row}\n${instead}`);
  Bun.spawn(["rex", "send-key", "-s", block, "-b", block, KEY], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
}

const CARRIED = ["JESTER_STATE", "JESTER_CONFIG", "CLAUDE_CONFIG_DIR", "BAT_THEME", "VISUAL", "EDITOR", "PATH"];

/** Open the diff beside a pane. Returns what went wrong, or null. */
export function openDiff(block: string, session: string): string | null {
  if (openDiffs().some((d) => d.block === block)) return null;
  const env = CARRIED.filter((k) => process.env[k]).flatMap((k) => ["--env", `${k}=${process.env[k]}`]);
  const r = rex(["split", "-s", block, "-b", block, "--split=right", `--ratio=${loadConfig().width}`, "--focus=false", "--label", "jester", "--shell=none", ...env, "--", BIN, "diff", session, "--beside", block]);
  return r.ok ? null : r.out;
}

/** The diff panes that are open. */
function openDiffs(): { pid: number; block: string }[] {
  try {
    return readdirSync(VIEW)
      .filter((f) => f.endsWith(".diff"))
      .flatMap((f) => {
        try {
          const [pid, block] = readFileSync(join(VIEW, f), "utf8").split(" ");
          if (!block) return [];
          process.kill(Number(pid), 0); // throws when it is gone
          return [{ pid: Number(pid), block }];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

/** Close the diff beside a pane. */
export function closeDiff(block: string): void {
  for (const d of openDiffs()) {
    if (d.block !== block) continue;
    // A number left behind by a crash may be another program's by now.
    const is = Bun.spawnSync(["ps", "-ww", "-o", "command=", "-p", String(d.pid)], { stdout: "pipe", stderr: "ignore" }).stdout.toString();
    if (/\bcli\.ts diff /.test(is)) process.kill(d.pid, "SIGTERM");
  }
}

/** Note that this process is the diff of `session`, beside `block`. Returns how to take it back. */
export function holdDiff(session: string, block: string): () => void {
  mkdirSync(VIEW, { recursive: true });
  writeFileSync(viewPath(session, "diff"), `${process.pid} ${block}`);
  return () => {
    for (const ext of ["diff", "goto", "step", "json"] as const) rmSync(viewPath(session, ext), { force: true });
  };
}

/** The panes processes run in, from the variable Rex sets there. */
export async function blocksOf(pids: number[]): Promise<Map<number, string>> {
  if (process.platform === "linux") {
    const of = (pid: number) => {
      try {
        return readFileSync(`/proc/${pid}/environ`, "utf8").match(/(?:^|\0)REX_BLOCK=(block:[^\0]+)/)?.[1];
      } catch {
        return undefined; // over, or not yours
      }
    };
    return new Map(pids.flatMap((pid) => ((b) => (b ? [[pid, b] as const] : []))(of(pid))));
  }
  const p = Bun.spawn(["ps", "-Eww", "-o", "pid=,command=", "-p", pids.join(",")], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const found = (await new Response(p.stdout).text()).matchAll(/^ *(\d+) .*?\bREX_BLOCK=(block:\S+)/gm);
  return new Map([...found].map((m) => [Number(m[1]), m[2] as string]));
}

/** What a program in a pane last said it is doing. */
export interface Report {
  state: string;
  kind?: string;
  effective_app?: string;
}

const REPORTS = `
local out, attached = {}, {}
local found = rex.call("target.resolve", { kinds = { "session" }, queries = rex.args.blocks })
for _, r in ipairs(found and found.results or {}) do
  if r.target then
    -- Rex answers only for sessions this call is attached to. It ends with the call.
    if not attached[r.target.session_id] then
      rex.call("session.attach", { session_id = r.target.session_id })
      attached[r.target.session_id] = true
    end
    local said = rex.call("com.superlogical.terminal.program_status", { session_id = r.target.session_id, block_id = r.query })
    if said and #said.records > 0 then out[#out + 1] = { block = r.query, records = said.records } end
  end
end
return { panes = out }`;

/** The reports Rex holds for some panes, in any of its sessions, with one call. */
export async function reports(blocks: string[]): Promise<Map<string, Report[]>> {
  if (!blocks.length) return new Map();
  try {
    const p = Bun.spawn(["rex", "do", "--autostart=false", "--timeout=2s", "-e", REPORTS, "--args", JSON.stringify({ blocks }), "--json"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const { panes } = JSON.parse(await new Response(p.stdout).text());
    return new Map((Array.isArray(panes) ? panes : []).map((x: { block: string; records: Report[] }) => [x.block, x.records]));
  } catch {
    return new Map(); // no Rex, or no answer
  }
}

/** Go to a pane, in whichever Rex session it is. */
export function focus(block: string): boolean {
  if (!rex(["focus", "-s", block, block]).ok) return false;
  try {
    // Rex finds a pane only in the session it is told, and shows another only when asked to.
    const at = JSON.parse(rex(["block", "inspect", "-s", block, block, "--json"]).out);
    const here = process.env.REX_BLOCK ? JSON.parse(rex(["block", "inspect", "-s", process.env.REX_BLOCK, process.env.REX_BLOCK, "--json"]).out).session_id : null;
    return at.session_id === here || rex(["do", "session.select", `session_id=${at.session_id}`, `window_id=${at.block.window_id}`]).ok;
  } catch {
    return false;
  }
}
