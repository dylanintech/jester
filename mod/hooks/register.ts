// jester, inside Claude Code: the /jester command, and the two halves of keeping the
// transcript and the diff pane together.
//
//   rows on screen      ──► view/<session>.json   written as you scroll
//   ← → on no text      ──► view/<session>.step   the diff pane steps a turn
//   shift+f12           ◄── view/<session>.goto   the diff pane presses it to scroll here

import type { Register } from 'claude-code'

// Oldest report first. A row the transcript jumps far away from never reports that it left,
// so what is on screen is the newest reports, up to the height of the transcript.
const rows = new Map<string, [lines: number, report: number]>()
let reports = 0
let height = 1000
let bottom = true
// Nothing is written until there is a diff pane to read it.
let isOn = false
// The row the diff pane asked for and the transcript does not have: compacted away.
let missing = ''
let isWriting = false
let isStale = false
let last = ''

function onScreen(): Record<string, [number, number]> {
  let room = height
  const seen: Record<string, [number, number]> = {}
  for (const [id, row] of [...rows].reverse()) {
    room -= row[0]
    if (room < 0) rows.delete(id)
    else seen[id] = row
  }
  return seen
}

async function base($: any): Promise<string> {
  const state = (await $.env.get('JESTER_STATE')) ?? `${await $.env.get('HOME')}/.local/state/jester`
  return `${state}/view/${await $.session.id()}`
}

async function publish($: any): Promise<void> {
  if (!isOn) return
  isStale = true
  if (isWriting) return
  isWriting = true
  try {
    while (isStale) {
      isStale = false
      const path = await base($)
      const text = JSON.stringify({ rows: onScreen(), bottom, missing })
      if (path + text !== last) await $.fs.write(`${path}.json`, text)
      last = path + text
    }
  } catch {
    // The next scroll writes again.
  } finally {
    isWriting = false
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({
      name: 'jester',
      description: "Open this session's diffs beside it, turn by turn",
      immediate: true,
      isTerminalOnly: true,
    })
    // `jester` started this session, or a diff pane was open before a reload.
    const path = await base($)
    if ((await $.env.get('JESTER')) || (await $.fs.exists(`${path}.diff`))) isOn = true
    await publish($)
    return started
  })

  on('command.run', { command: 'jester' }, async $ => {
    const block = await $.env.get('REX_BLOCK')
    if (!block) return { text: 'jester opens its diff in a Rex split, and this terminal is not in Rex.' }
    isOn = true
    last = ''
    await publish($)
    const r = await $.process.run([`${$.plugin.root}/../bin/jester`, 'beside', await $.session.id(), block])
    return r.exitCode === 0 ? {} : { text: `jester: ${r.stderr.trim() || r.stdout.trim()}` }
  })

  on('ui.render', { component: ['UserMessage', 'AssistantMessage', 'ToolUse', 'ToolResult', 'ToolGroup', 'CommandOutput', 'TurnDuration'] }, ($, e, next) => {
    const s = (e.props as { onScreen?: { first: number; last: number } | null }).onScreen
    // A call and its result are two rows with one id.
    const id = e.component === 'ToolResult' ? `result-${e.requestId}` : e.requestId
    rows.delete(id)
    if (s && e.requestId !== 'placeholder') rows.set(id, [s.last - s.first + 1, ++reports])
    // Less the prompt box and the line under it.
    if (e.viewport) height = e.viewport.rows - 4
    void publish($)
    return next(e)
  })

  // Is the transcript at its end?
  on('ui.render', { component: 'AbovePrompt' }, ($, e, next) => {
    bottom = e.props.view?.isScrolledBack !== true
    void publish($)
    return next(e)
  })

  // Counts as your own key press, which scrolling the transcript asks for: you pressed a key
  // in the diff pane, and it passed the press on.
  on('ui.key', { component: 'Prompt', key: 'f12' }, async ($, e, next) => {
    if (!e.shift) return next(e)
    isOn = true
    const [row, instead] = (await $.fs.read(`${await base($)}.goto`)).trim().split('\n')
    if (!row) {
      last = ''
      void publish($)
      return {}
    }
    const moved = await $.ui.scroll({ to: { requestId: row }, block: 'start' })
    missing = moved.deny ? row : ''
    // Compacted away: to the first prompt after the compaction, the nearest there is.
    if (missing && instead) await $.ui.scroll({ to: { requestId: instead }, block: 'start' })
    void publish($)
    return {}
  })

  // With nothing typed, ← sends the session to the background. Beside its diffs it steps back a
  // turn instead, and → steps forward, so the arrows do the same in both panes.
  for (const key of ['left', 'right']) {
    on('ui.key', { component: 'Prompt', key }, async ($, e, next) => {
      if (e.ctrl || e.shift || e.meta) return next(e)
      if ((await $.prompt.read()).text !== '') return next(e)
      const path = await base($)
      if (!(await $.fs.exists(`${path}.diff`))) return next(e)
      isOn = true
      await $.fs.write(`${path}.step`, key)
      return {}
    })
  }
}
