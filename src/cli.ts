#!/usr/bin/env bun
// jester: what your agent changed, turn by turn, beside the session.
//
// Each command loads only what it needs, so the hook (`jester rec`) starts quickly.

const HELP = `jester: what your agent changed, turn by turn, beside the session.

  jester                  every Claude Code session on this machine. Enter opens one with its diffs
  /jester                 in a Claude Code session: open its diffs beside it

  jester diff <session>   one session's diffs, in this terminal
  jester install          add /jester and the recording hooks to Claude Code
  jester uninstall        take them out again. What was recorded stays
  jester store            what is recorded, and how much room it takes
  jester clean            delete recordings of sessions Claude Code no longer has (also done daily)
`;

const [cmd, ...args] = process.argv.slice(2);

function die(message: string): never {
  process.stderr.write(`jester: ${message}\n`);
  process.exit(1);
}

async function main(): Promise<number> {
  switch (cmd) {
    case undefined: {
      if (!process.stdout.isTTY) die("needs a terminal");
      return (await import("./home.ts")).runHome();
    }
    case "diff": {
      const id = args[0] ?? die("usage: jester diff <session id>");
      if (!process.stdout.isTTY) die("needs a terminal");
      const at = args.indexOf("--beside");
      return (await import("./pane.ts")).runPane(id, at > 0 ? (args[at + 1] ?? null) : null);
    }
    case "beside": {
      // What /jester runs: the diff in a split beside a pane.
      const [id, block] = args;
      if (!id || !block) die("usage: jester beside <session id> <rex block>");
      const live = (await import("./session.ts")).liveSessions().get(id);
      // Its environment names the pane it was started from, not the one it is shown in.
      if (live?.job) die("this session runs in the background. Open it from `jester` to see its diffs beside it.");
      const wrong = (await import("./rex.ts")).openDiff(block, id);
      return wrong ? die(wrong) : 0;
    }
    case "rec":
      return (await import("./record.ts")).runHook(args.includes("--verbose"));
    case "store":
      process.stdout.write((await import("./clean.ts")).store() + "\n");
      return 0;
    case "clean": {
      const n = (await import("./clean.ts")).clean();
      process.stdout.write(`${n} recorded moments of sessions that are gone were deleted.\n`);
      return 0;
    }
    case "install":
    case "uninstall": {
      const { install, uninstall } = await import("./install.ts");
      process.stdout.write((cmd === "install" ? install() : uninstall()) + "\n");
      return 0;
    }
    case "help":
    case "--help":
    case "-h":
      process.stdout.write(HELP);
      return 0;
    default:
      process.stderr.write(`jester: no command "${cmd}"\n\n${HELP}`);
      return 1;
  }
}

process.exit(await main().catch((e: Error) => die(e.message)));
export {};
