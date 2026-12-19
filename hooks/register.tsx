import { atom, read, update } from 'claude-code'
import type {
  EngineInterface,
  Register,
  Timer,
  TurnStepChunk,
} from 'claude-code'

import type { LiveCode } from '../types'

type Job = {
  id: string
  loop: string
  doing: string
  path: string
  said: string
  isThought: boolean
  above: string
  line?: number
  cut: string
  add: string
  below: string
  typed: number
  breaks: number
  followed: number
  wait: number
  isOpen: boolean
  isStarted: boolean
  isDone: boolean
}
type Outcome = {
  originalFile?: string | null
  oldString?: string
  newString?: string
  replaceAll?: boolean
  file?: { content?: string; startLine?: number }
}

const PANE = 'live-code'
const TAB_ROWS = 18
const TAB_COLUMNS = 80
const TICK = 40
const CONTEXT = 50
const CURSOR = '█'
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g
const VERBS: Record<string, string> = {
  Write: 'writing',
  Edit: 'editing',
  NotebookEdit: 'editing',
  Read: 'reading',
  Bash: 'running a command',
}
const IDLE: LiveCode = {
  loop: 'main',
  doing: 'idle',
  path: '',
  code: '',
  said: '',
  isThought: false,
  trail: [],
}
const view = atom({ plugin: 'live-code', key: 'view' } as const, IDLE, {
  shape: 'view-2',
})

let queue: Job[] = []
let aside = { loop: 'main', doing: 'idle', said: '', isThought: false }
let ticker: Timer | undefined
let isDirty = false
let isBusy = false
let calls = 0
let isWatching = false
let played: string[] = []
let mirror: string | undefined
let unwritten: LiveCode | undefined
let isWriting = false

const clean = (text: string) => text.replace(CONTROLS, '')
const quietly = (work: () => void) => {
  try {
    work()
  } catch {
    return
  }
}
const breaksIn = (text: string) => text.split('\n').length - 1
const lastLines = (text: string) =>
  text.slice(-CONTEXT * 400).split('\n').slice(-CONTEXT)
const firstLines = (text: string) =>
  text.slice(0, CONTEXT * 400).split('\n').slice(0, CONTEXT).join('\n')

const partial = (json: string): Record<string, unknown> => {
  const escape = /(\\+)(u[0-9a-fA-F]{0,3})?$/.exec(json)
  const slashes = escape?.[1]?.length ?? 0
  const whole =
    escape && slashes % 2 === 1
      ? json.slice(0, escape.index + slashes - 1)
      : json

  for (const end of ['"}', '}', '']) {
    try {
      const input: Record<string, unknown> = JSON.parse(whole + end)
      const open = end === '"}' ? Object.keys(input).at(-1) : undefined

      if (open === 'file_path' || open === 'notebook_path') {
        delete input[open]
      }

      return input
    } catch {
      continue
    }
  }

  return {}
}

const edits = (
  before: string,
  old: string,
  fresh: string,
  isAll: boolean,
): Partial<Job>[] => {
  const shared = Math.min(old.length, fresh.length)
  let lead = 0
  let tail = 0

  while (lead < shared && old[lead] === fresh[lead]) {
    lead += 1
  }

  while (tail < shared - lead && old.at(-1 - tail) === fresh.at(-1 - tail)) {
    tail += 1
  }

  const found: Partial<Job>[] = []
  let text = before
  let from = text.indexOf(old)

  while (from >= 0 && found.length < 20) {
    const start = text.slice(0, from + lead)

    found.push({
      above: lastLines(start).join('\n'),
      line: breaksIn(start) + 1,
      cut: old.slice(lead, old.length - tail),
      add: fresh.slice(lead, fresh.length - tail),
      below: firstLines(text.slice(from + old.length - tail)),
    })
    text = text.slice(0, from) + fresh + text.slice(from + old.length)
    from = isAll && old !== '' ? text.indexOf(old, from + fresh.length) : -1
  }

  return found
}

const advance = (job: Job) => {
  const haste = Math.max(1, Math.ceil(job.add.length / 200)) * queue.length
  const isCalm = haste <= 3

  if (job.wait > 0 && isCalm) {
    job.wait -= 1

    return
  }

  job.wait = 0

  if (!job.isStarted) {
    job.isStarted = true
    isDirty = true
  } else if (job.typed < job.add.length) {
    const jitter = ((job.typed * 2654435761) >>> 0) % 3
    const end = job.add.indexOf('\n', job.typed)
    let to = Math.min(
      job.add.length,
      job.typed + Math.max(haste, 1 + (jitter >> 1)),
    )

    if (isCalm && end >= 0 && end < to) {
      to = end + 1

      while (job.add[to] === ' ' || job.add[to] === '\t') {
        to += 1
      }

      job.wait = 2
    } else if (isCalm && job.add[to - 1] === ' ') {
      job.wait = 1
    }

    job.breaks += breaksIn(job.add.slice(job.typed, to))
    job.typed = to
    isDirty = true
  } else if (!job.isOpen && !job.isDone) {
    job.isDone = true
    job.wait = 10
  } else if (!job.isOpen) {
    queue.shift()
    isDirty = true
  }
}

const frame = (old: LiveCode, job: Job | undefined): LiveCode => {
  if (!job) {
    return {
      ...old,
      loop: aside.loop,
      doing: aside.doing,
      said: aside.said || old.said,
      isThought: aside.said ? aside.isThought : old.isThought,
    }
  }

  const head = lastLines(job.above + job.add.slice(0, job.typed))
  const code =
    head.join('\n') +
    (job.add === '' && job.cut === '' ? '' : CURSOR) +
    (job.isStarted ? '' : job.cut) +
    job.below

  return {
    loop: job.loop,
    doing: job.doing,
    path: job.path,
    code: code
      .split('\n')
      .map(line => line.slice(0, 400))
      .join('\n'),
    cursor: head.length - 1,
    ...(job.line !== undefined && {
      startLine: job.line + job.breaks - head.length + 1,
    }),
    said: job.said || old.said,
    isThought: job.said ? job.isThought : old.isThought,
    trail:
      job.path === ''
        ? old.trail
        : [job.path, ...old.trail.filter(path => path !== job.path)].slice(0, 5),
  }
}

const step = async ($: EngineInterface) => {
  if (isBusy) {
    return
  }

  const job = queue[0]

  if (job) {
    advance(job)
  }

  if (!isDirty) {
    if (!job) {
      ticker?.cancel()
      ticker = undefined
    }

    return
  }

  isDirty = false
  isBusy = true

  try {
    const typing = queue[0]
    const shown = await update($, view, old => frame(old, typing))

    if (mirror) {
      void reflect($, shown)
    }

    if (typing && typing.followed !== typing.breaks) {
      typing.followed = typing.breaks
      void $.ui
        .scroll({ to: { key: 'cursor' }, in: PANE, block: 'center' })
        .catch(() => undefined)
    }
  } finally {
    isBusy = false
  }
}

const wake = ($: EngineInterface) => {
  isDirty = true
  ticker ??= $.clock.every(TICK, () => void step($).catch(() => undefined))
}

const status = ($: EngineInterface, loop: string, doing: string) => {
  aside =
    aside.loop === loop
      ? { ...aside, doing }
      : { loop, doing, said: '', isThought: false }
  wake($)
}

const job = (
  loop: string,
  id: string,
  tool: string,
  path: string,
  parts: Partial<Job>,
): Job => ({
  id,
  loop,
  doing: VERBS[tool] ?? `using ${tool}`,
  path,
  said: aside.loop === loop ? aside.said : '',
  isThought: aside.loop === loop && aside.isThought,
  above: '',
  cut: '',
  add: '',
  below: '',
  typed: 0,
  breaks: 0,
  followed: -1,
  wait: 6,
  isOpen: false,
  isStarted: false,
  isDone: false,
  ...parts,
})

const push = ($: EngineInterface, jobs: Job[]) => {
  queue.push(...jobs)
  wake($)
}

const write = (
  $: EngineInterface,
  loop: string,
  id: string,
  input: Record<string, unknown>,
  isOpen: boolean,
) => {
  if (typeof input.file_path !== 'string' || typeof input.content !== 'string') {
    return
  }

  const typing = queue.find(each => each.id === id)

  if (typing) {
    typing.add = clean(input.content)
    typing.isOpen = isOpen
  } else if (!played.includes(id)) {
    played = [...played.slice(-99), id]
    push($, [
      job(loop, id, 'Write', input.file_path, {
        add: clean(input.content),
        line: 1,
        isOpen,
      }),
    ])
  }
}

const begin = (
  $: EngineInterface,
  loop: string,
  id: string,
  tool: string,
  input: Record<string, unknown>,
) => {
  if (tool === 'Write') {
    write($, loop, id, input, false)
  } else if (tool === 'Bash' && typeof input.command === 'string') {
    push($, [job(loop, id, tool, '', { add: clean(input.command) })])
  } else {
    status($, loop, VERBS[tool] ?? `using ${tool}`)
  }
}

const settle = (
  $: EngineInterface,
  loop: string,
  id: string,
  tool: string,
  path: unknown,
  outcome: Outcome | undefined,
) => {
  if (tool === 'Write' && !outcome) {
    queue = queue.filter(each => each.id !== id)
    status($, loop, 'write not applied')
  }

  if (!outcome || typeof path !== 'string') {
    return
  }

  if (tool === 'Edit' && typeof outcome.newString === 'string') {
    const fresh = clean(outcome.newString)
    const found =
      typeof outcome.originalFile === 'string'
        ? edits(
            clean(outcome.originalFile),
            clean(outcome.oldString ?? ''),
            fresh,
            outcome.replaceAll === true,
          )
        : []

    push(
      $,
      (found.length > 0 ? found : [{ add: fresh }]).map((parts, at) =>
        job(loop, `${id}:${at}`, tool, path, parts),
      ),
    )
  } else if (tool === 'Read' && typeof outcome.file?.content === 'string') {
    push($, [
      job(loop, id, tool, path, {
        below: firstLines(clean(outcome.file.content)),
        line: outcome.file.startLine ?? 1,
        wait: 0,
      }),
    ])
  }
}

const listener = ($: EngineInterface, loop: string) => {
  let said = ''
  let isThought = false
  let call = { id: '', index: -1, name: '', json: '' }
  let unseen = 0

  return (chunk: TurnStepChunk) => {
    if (chunk.kind === 'thinking' || chunk.kind === 'text') {
      if (isThought !== (chunk.kind === 'thinking')) {
        said = ''
      }

      isThought = chunk.kind === 'thinking'
      said = (said + chunk.text).slice(-2000)
      aside = {
        loop,
        doing: isThought ? 'thinking' : 'explaining',
        said: clean(said).replace(/\s+/g, ' ').slice(-600),
        isThought,
      }
      wake($)
    } else if (chunk.kind === 'tool') {
      call = { id: chunk.id, index: chunk.index, name: chunk.name, json: '' }
      unseen = 0
      status($, loop, VERBS[chunk.name] ?? `using ${chunk.name}`)
    } else if (chunk.kind === 'input' && chunk.index === call.index) {
      call.json += chunk.json
      unseen += chunk.json.length
    }

    const isDue =
      chunk.kind === 'stop' || unseen >= Math.max(32, call.json.length >> 8)

    if (call.name === 'Write' && isDue) {
      unseen = 0
      write($, loop, call.id, partial(call.json), true)
    }
  }
}

const around = (count: number, at: number, rows: number) =>
  Math.max(0, Math.min(at - Math.floor(rows * 0.6), count - rows))

const folded = (code: string, cursor: number, width: number) => {
  const rows: string[] = []
  const lineOf: number[] = []
  let at = 0

  code.split('\n').forEach((line, index) => {
    const chars = [...line.replace(/\t/g, '    ')]

    if (index === cursor) {
      at = rows.length + Math.max(0, Math.floor(chars.indexOf(CURSOR) / width))
    }

    do {
      rows.push(chars.splice(0, width).join(''))
      lineOf.push(index)
    } while (chars.length > 0)
  })

  return { rows, lineOf, at }
}

const page = (shown: LiveCode) => {
  const { rows, lineOf, at } = folded(shown.code, shown.cursor ?? 0, TAB_COLUMNS)
  const first = around(rows.length, at, TAB_ROWS)
  const code = rows.slice(first, first + TAB_ROWS).join('\n')
  const fence = '`'.repeat(
    Math.max(3, ...(code.match(/`+/g) ?? []).map(run => run.length + 1)),
  )
  const language =
    shown.path === '' ? 'bash' : (/\.(\w+)$/.exec(shown.path)?.[1] ?? '')

  return [
    `# ${shown.doing}${shown.loop === 'main' ? '' : ' (subagent)'}`,
    shown.startLine === undefined
      ? shown.path
      : `${shown.path}, from line ${shown.startLine + (lineOf[first] ?? 0)}`,
    shown.code === ''
      ? 'Waiting for Claude to open a file.'
      : `${fence}${language}\n${code}\n${fence}`,
    shown.said &&
      shown.said
        .slice(-600)
        .split('\n')
        .map(line => `> ${line}`)
        .join('\n'),
  ]
    .filter(Boolean)
    .join('\n\n')
}

const reflect = async ($: EngineInterface, shown: LiveCode) => {
  unwritten = shown

  if (isWriting) {
    return
  }

  isWriting = true

  try {
    while (unwritten && mirror) {
      const text = page(unwritten)
      unwritten = undefined
      await $.fs.write(`${mirror}.part`, text)
      await $.fs.rename(`${mirror}.part`, mirror)
    }
  } catch (error) {
    mirror = undefined
    $.ui.toast(`live-code: the editor tab stopped updating: ${String(error)}`)
  } finally {
    isWriting = false
  }
}

const openTab = async ($: EngineInterface) => {
  const entry = await $.env.get('CLAUDE_CODE_ENTRYPOINT').catch(() => undefined)

  if (entry !== 'claude-vscode') {
    return ''
  }

  const temp = (await $.env.get('TMPDIR').catch(() => undefined)) ?? '/tmp'
  const path = `${temp}/live-code/${await $.session.id()}/Live code.md`

  await $.fs.write(path, page(await read($, view)))
  const ran = await $.process.run(['code', '-r', path], { timeoutMs: 10000 })

  if (ran.exitCode !== 0) {
    throw new Error(`code exited ${ran.exitCode}: ${ran.stderr.trim()}`)
  }

  mirror = path

  return ' It also plays in the editor tab "Live code.md".'
}

const open = ($: EngineInterface) =>
  $.ui.open({ id: PANE, title: 'Live code', columns: 72, rows: 24 })

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'live-code',
      description:
        'Watch Claude type its code in a pane beside the chat, and in VS Code an editor tab',
    })

    return next(e)
  })

  on('command.run', { command: 'live-code' }, async $ => {
    const opened = await open($)
    isWatching = opened.isPlaced

    if (!opened.isPlaced) {
      return {
        text: `The live code pane has nowhere to open here: ${opened.reason}`,
      }
    }

    const tab = await openTab($).catch(
      error => ` The editor tab did not open: ${String(error)}`,
    )

    return { text: `Live code pane opened.${tab}` }
  })

  on('turn.step', async function* ($, e, next) {
    isWatching = (await $.ui.panes().catch(() => [])).some(
      pane => pane.id === PANE && pane.isPlaced,
    )

    if (!isWatching) {
      return yield* next(e)
    }

    const loop = e.agentId ?? 'main'
    const hear = listener($, loop)

    try {
      for await (const chunk of next(e)) {
        yield chunk
        quietly(() => hear(chunk))
      }
    } finally {
      for (const each of queue) {
        if (each.loop === loop) {
          each.isOpen = false
        }
      }
    }
  })

  on('tool.call', async ($, e, next) => {
    if (!isWatching) {
      return next(e)
    }

    const loop = e.agentId ?? 'main'
    const id = e.tool_use_id ?? `call-${(calls += 1)}`
    const tool = String(e.tool)
    const input: Record<string, unknown> = { ...e }

    quietly(() => begin($, loop, id, tool, input))
    const ran = await next(e)
    const outcome = ran.deny || ran.isError ? undefined : ran.result
    quietly(() =>
      settle($, loop, id, tool, input.file_path, outcome as Outcome | undefined),
    )

    return ran
  })

  on('turn.complete', ($, e, next) => {
    if (isWatching && e.agentId === undefined) {
      status($, 'main', 'idle')
    }

    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Code, Text } = $.ui.resolve(e)
    const shown = await read($, view)
    const said = e.props.placement === 'inline' ? 2 : 4
    const width = Math.max(20, (e.props.bodyColumns || 60) - 4)
    const { rows: lines, lineOf, at } =
      e.surface === 'vscode'
        ? folded(shown.code, shown.cursor ?? 0, width)
        : { rows: shown.code.split('\n'), lineOf: [], at: shown.cursor ?? 0 }
    const rows =
      e.surface === 'terminal'
        ? lines.length
        : Math.max(3, (e.props.scroll?.bodyRows || 24) - 4 - said)
    const first = around(lines.length, at, rows)
    const room = (e.props.bodyColumns ?? 60) * 3

    return (
      <Box flexDirection="column">
        <Text bold>
          {shown.doing}
          {shown.loop === 'main' ? '' : ' (subagent)'}
        </Text>
        <Text wrap="truncate-end">
          {shown.trail.map(path => (
            <Text inverse={path === shown.path} dimColor={path !== shown.path}>
              {` ${path.split('/').slice(-2).join('/')} `}
            </Text>
          ))}
        </Text>
        {shown.code === '' ? (
          <Text dimColor>Waiting for Claude to open a file.</Text>
        ) : (
          <Box overflowY="scroll" flexDirection="column">
            <Box flexDirection="column">
              <Code
                source={lines.slice(first, first + rows).join('\n')}
                wrap="truncate-end"
                {...(shown.path === ''
                  ? { language: 'bash' }
                  : { path: shown.path })}
                {...(shown.startLine !== undefined && {
                  startLine: shown.startLine + (lineOf[first] ?? first),
                })}
              />
              <Box key="cursor" position="absolute" top={at - first} right={0}>
                <Text> </Text>
              </Box>
            </Box>
          </Box>
        )}
        <Text
          italic={shown.isThought}
          dimColor={shown.isThought}
          maxLines={said}
        >
          {shown.said.length > room
            ? `…${shown.said.slice(-room)}`
            : shown.said}
        </Text>
      </Box>
    )
  })
}
