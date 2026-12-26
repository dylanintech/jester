# Working on jester

A session's diffs beside it, turn by turn. [README.md](README.md) says what it does, how a diff is worked
out, what is kept where, and which file does what. Keep it small: no runtime dependencies, no build.

```sh
bun install       # types only
bun run check     # tsc
bun test          # a few seconds. Uses temp folders only
```

## Never

- Write to or delete anything in `~/.claude`, except the hooks and the one link `src/install.ts` manages.
- Write inside the user's repositories. Snapshots use their own index and their own objects.
- Delete anything of jester's that a session with a transcript still needs (`src/clean.ts`).
- Print from `jester rec`: the output of a UserPromptSubmit hook goes to the model.
- Read a folder in `never`, for a diff or for a snapshot.

## Easy to get wrong

- `jester install` points the hooks and the mod at this folder. An edit here is live at the user's next
  prompt, and a hook that fails says nothing. Try bigger changes in a copy, with `JESTER_STATE`,
  `JESTER_CONFIG` and `CLAUDE_CONFIG_DIR` set to temp folders.
- The hook runs before every prompt. Keep it fast: `src/cli.ts` loads only what a command needs, and
  a snapshot stays within `LIMITS` in `src/shadow.ts`.
- A piece of a string keeps the whole string in memory. Copy what is kept from a large output
  (`src/diff.ts`).
- Read command output that may be large by way of a file. Bun's pipes take a lot of memory for it.
- Objects are borrowed from the user's repository, so one can disappear when they run `git gc`. Say so
  (`NoText`); never show it as an empty file.
- Rex answers only about sessions the call is attached to (`REPORTS` in `src/rex.ts`).
- Functions marked `Pure:` have no side effects and are where most tests are.
