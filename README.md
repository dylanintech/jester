# jester

<img src="assets/screenshot.webp" width="900" alt="jester's list of sessions in a circus tent, under a logo of a jester hat and illuminated letters. Each running session says if it is working, done, or needs permission.">

A pull request view of a Claude Code session, one turn at a time, in a
[Rex](https://www.superlogical.com/rex) split beside it. Scroll the session and the diff
follows. Step through the diffs and the session follows.

```
┌ claude ───────────────────────┬ jester ──────────────────────────────────┐
│ ❯ rotate the signing keys     │ ‹ turn 3/18 ›  all turns   2 files +19 −4 │
│                               │ rotate the signing keys                   │
│ ⏺ Every token is signed with  │ src/auth/keys.ts +15 −4                   │
│   one secret, so…             │  12     - const key = env.SECRET          │
│                               │      12 + const key = newest(keys)        │
└───────────────────────────────┴───────────────────────────────────────────┘
        scroll  ─────────────────────►  shows that turn
        goes to that prompt  ◄────────  ← →
```

Small, unopinionated, no dependencies, made to be taken apart. [Do what you want with it](LICENSE.md);
it comes with no warranty.

## Install

You need [Claude Code](https://claude.com/claude-code), [Rex](https://www.superlogical.com/rex),
[Bun](https://bun.sh) 1.3.14 or newer, `git` and [`bat`](https://github.com/sharkdp/bat). Made and
tested on macOS. On Linux it should work and is untested.

```sh
git clone https://github.com/dylanintech/jester && cd jester
ln -s "$PWD/bin/jester" ~/.local/bin/jester    # any folder in your PATH
jester install
```

`jester install` links the mod into `~/.claude/skills` and adds five hooks to
`~/.claude/settings.json`, keeping a copy of how it was in `settings.json.before-jester`.
`jester uninstall` takes both out. Sessions started after it are recorded. Following the scroll
needs Claude Code's fullscreen mode.

## Two ways in

- **`/jester`** in a Claude Code session opens its diffs beside it. It works in the middle of
  a turn, costs no tokens, and leaves the focus where it is.
- **`jester`** in a terminal lists every session on the machine, as a tree of the folders they
  ran in. Enter opens one right there with its diffs beside it, and leaving Claude Code comes
  back to the tree. A session that is already running is not opened twice: its pane gets the
  focus, in whichever Rex session it is. One that runs in the background is attached to.

## Keys

| Diff pane | |
|---|---|
| `←` `→` | the turn before, the turn after (turns that changed nothing are skipped) |
| `a` | every turn as one diff, and back |
| `t` | the list of turns |
| `j` `k` `d` `u` `g` `G`, wheel | scroll |
| `n` `p` | next file, previous file |
| `enter`, or a click on its header | close or open a file |
| `e` | close or open every file |
| `s` | side by side |
| `o` | options |
| `q` | close |

Lockfiles and very large diffs start closed. While the diff is open, `←` and `→` also step
turns from Claude Code's own pane when nothing is typed there. Without the diff, `←` there
sends the session to the background, as always.

In the tree: `j` `k` move, `h` `l` fold, `/` searches, `enter` opens, `o` is the options.

A running session shows its status, the one Rex has for its pane: `●` working, `●` in red when it
needs you (permission, a question, a sign-in), `✓` done, `✕` failed, `○` idle. `·` is not running.
Outside Rex or in the background, it is what Claude Code notes itself: working, needs you or idle.

## What a turn's diff is

A turn runs from your prompt to your next one.

- **Recorded** (the hooks were on): the folder just before your prompt against the folder when
  the agent stopped. Changes made by shell commands are in it. Files that another session
  wrote at the same time with its edit tools are left out. While a turn is running, its diff
  runs to now.
- **Not recorded** (older sessions): the edits in Claude Code's transcript, replayed. Changes
  made by shell commands are missing.

"All turns" is each file as it was before the first turn that touched it, against how the last
turn that touched it left it. What was written and later undone does not show.

## What it keeps, and where

```
 you send a prompt ──► snapshot ─┐                     ┌─ turn 3 = the first against the second
                                 ├─► two git trees ────┤
 the agent stops ────► snapshot ─┘                     └─ worked out when you look, never stored

 your repository                        ~/.local/state/jester/rec/<repo>-<hash>/
   .git/objects  ◄──── borrowed ───────   git/           only what your git does not have
   (never written to)                     events.jsonl   one line per turn boundary
```

A snapshot is a git tree: a file that did not change costs nothing, and one that did is stored
once. Diffs are not stored. The pane compares two trees when you look at a turn, and keeps the last
few in memory.

- **Your sessions are safe.** jester only reads Claude Code's transcripts. It never changes or
  deletes one, and never writes inside your repositories.
- **It cleans up after itself.** Claude Code deletes old transcripts (after 30 days, by default).
  Once a day jester deletes recordings that are over 30 days old and whose transcript is gone, and
  packs the rest. `jester clean` does it now. `jester store` shows what is kept.
- **It has limits**, because it runs before each prompt. A new or changed file over 10 MB is left
  out. Over 20,000 of them, 250 MB of them or 8 seconds, the folder is not recorded for an hour:
  the diffs then come from the transcript, and the pane says so.
- **It holds copies of your code** and the start of your prompts, so only you can open the folder.
  Anything git does not ignore is in there, an `.env` you forgot to ignore too. Nothing is sent
  anywhere. Folders in `never` are not read at all. To be rid of everything, delete
  `~/.local/state/jester`.

Measured on an M-series laptop:

| | |
|---|---|
| a snapshot of a repository of 100,000 files | 0.6 s |
| a turn that changed 15,000 files | drawn in 3 s, 115 MB of memory. The first 4,000 show their lines |
| a session of 1,000 turns and 6,000 edits (311 MB of transcript) | open in 1.3 s, 700 MB of memory |
| an ordinary session, open for a day | 15 to 50 MB of memory |

## Limits

- A resumed session starts at its last compaction: Claude Code no longer has the turns before
  it. Their diffs still open, Claude Code goes to the first prompt after the compaction, and
  the diff pane says so.
- A session started before `jester install` does not scroll with its diff until it is restarted.
- While Claude Code shows a permission question it takes no other keys, so a step in the diff
  pane does not scroll it.
- `/jester` typed in a background session cannot tell which pane it is shown in. Open that
  session from `jester` instead.
- A turn's shell changes are recorded in the repository the session started in, and in any other
  repository its edit tools wrote to first.

## Options

One file, `~/.config/jester/config.toml`. Everything in it is optional and explained in its
comments. `o`, in the tree or in the diff pane, opens a panel that changes it: `←` `→` go through
an option's values and the screen follows at once, and `e` opens the file in your editor. What
is open follows the file, however it was changed, and your comments stay.

| | |
|---|---|
| `theme` | `github`, `terminal` (your terminal's own colours), `catppuccin`, `dracula`, `gruvbox`, `monokai`, `nord`, `one`, `solarized` |
| `syntax` | the code's colours: any theme `bat --list-themes` names, your own included. `auto` goes with the theme, or with `BAT_THEME` when that is set |
| `background` | your terminal's, or the theme's |
| `layout` | `unified` or `split` |
| `context` | unchanged lines around each change |
| `width` | the diff's share of the split, in percent |
| `stickers` | the logo, and the tent around the sessions. `off` gives their room to the list. With them on, the list is in the tent's white and red, and the theme colours the diffs |
| `[colors]` | any colour of your own, over the theme's |
| `never` | folders jester does not read (default: none) |
| `[[moved]]` | folders you renamed. Old sessions still name the old path |

```toml
theme = "gruvbox"
syntax = "Nord"

[colors]
accent = "#ff00aa"
green = "#00d7a7"   # the tints of added lines follow
```

## Layout

```
src/session.ts   a session: transcript → turns → the files each one changed
src/history.ts   a file before and after each edit, from what the transcript kept
src/diff.ts      git's hunks and bat's colours, drawn as rows
src/pane.ts      the diff pane
src/home.ts      the tree of sessions
src/status.ts    what each running session is doing, from Rex
src/config.ts    the options file · src/theme.ts: its colours · src/settings.ts: the `o` panel
src/stickers.ts  the logo and the tent, as pictures in the terminal
assets/          those pictures, made by tools/stickers.sh from the cut-outs in tools/stickers; the hat is drawn in tools/hat
src/rex.ts       the split, the focus, and the files the pane and the mod share
src/record.ts    the hook · src/shadow.ts, src/store.ts: the snapshots it takes
src/clean.ts     what is thrown away, and when
src/install.ts   jester install
mod/             inside Claude Code: /jester, which rows are on screen, scrolling to one
test/            bun test
```

The pictures use kitty's graphics protocol, which Rex speaks. A terminal that does not say it
does gets a plain title instead.

Where they are from, and what you may do with them: [assets/README.md](assets/README.md).

How the two stay together: the mod writes which transcript rows are on screen to a small file
named after the session, and the pane reads it. The other way, the pane writes the row to go to and presses `shift+f12`
in Claude Code's pane, and the mod scrolls there.

## Changing it

`bun install` once for the types, then `bun test` and `bun run check`. [AGENTS.md](AGENTS.md) is what
to know first, for you or your agent. A new theme is one line in `src/theme.ts`.

## Licence

[0BSD](LICENSE.md): use, copy, change, sell, with or without credit. No warranty of any kind. The
pictures in `assets/` are free to use too: [where they are from](assets/README.md).
