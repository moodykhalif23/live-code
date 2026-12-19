import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, TurnStepChunk, TurnStepResult, UiPane } from 'claude-code'

import type { LiveCode } from '../types'

const PANE = {
  plugin: 'live-code',
  component: 'Pane',
  requestId: 'live-code',
  props: {
    title: 'Live code',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const
const SURFACES = ['terminal', 'desktop', 'vscode', 'mobile'] as const

const STEP = { turnId: 't1', index: 0, model: 'test', messageCount: 1 }
const DONE: TurnStepResult = {
  turnId: 't1',
  index: 0,
  answer: '',
  toolUses: [],
  stopReason: 'tool_use',
  usage: null,
}
const STOP: TurnStepChunk = { kind: 'stop', stopReason: 'tool_use', usage: null }

const PAGE = 'const a = 1\nconst b = "two" // a longer line, café'
const WRITE: TurnStepChunk[] = [
  { kind: 'thinking', index: 0, text: 'The page needs a title.' },
  { kind: 'tool', index: 1, id: 'toolu_1', name: 'Write' },
  {
    kind: 'input',
    index: 1,
    json: '{"file_path":"/app/src/page.tsx","content":"const a = 1\\',
  },
  {
    kind: 'input',
    index: 1,
    json: 'nconst b = \\"two\\" // a longer line, caf\\u00',
  },
  { kind: 'input', index: 1, json: 'e9"}' },
  STOP,
]

const world = (on: On) => {
  const views: LiveCode[] = []
  let panes: UiPane[] = []

  on('ui.open', (_, e) => {
    panes = [{ id: e.id, title: 'Live code', isShown: true, isFocused: false, isPlaced: true }]

    return { value: { isPlaced: true } }
  })
  on('ui.panes', () => ({ value: panes }))
  on('state.set', { plugin: 'live-code', key: 'view' }, (_, e, next) => {
    views.push(e.value.value)

    return next(e)
  })

  return {
    clock: mock.clock(on),
    views,
    isOpen: () => panes.length > 0,
    close: () => {
      panes = []
    },
  }
}

const openPane = ($: Engine) =>
  $.command.run({
    command: 'live-code',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: true, columns: 160 },
  })

const typed = (views: LiveCode[]) => views.map(each => each.code.replace('█', ''))

const shown = async ($: Engine, surface: (typeof SURFACES)[number]) => {
  const ui = await $.ui.mount({ ...PANE, surface })
  const code = await ui.find({ type: 'Code' })
  const texts = (await ui.findAll({ type: 'Text' })).map(text => text.text)
  await ui.unmount()

  return { code, texts }
}

test('a Write is typed out once as the clock moves and the reply passes through whole', async ($, on) => {
  const { clock, views } = world(on)

  on('turn.step', async function* () {
    yield* WRITE

    return DONE
  })
  on('tool.call', () => ({ result: { type: 'create', content: PAGE } }))

  await openPane($)
  const heard: TurnStepChunk[] = []

  for await (const chunk of $.turn.step(STEP)) {
    heard.push(chunk)
  }

  expect(heard).toEqual(WRITE)
  expect(views).toEqual([])

  await clock.advance(4000)
  const frames = typed(views)

  expect(frames.every(code => PAGE.startsWith(code))).toBe(true)
  expect(frames.every((code, at) => code.length >= (frames[at - 1] ?? '').length)).toBe(true)
  expect(new Set(frames).size).toBeGreaterThan(15)
  expect(frames.at(-1)).toBe(PAGE)

  const settled = views.length
  await clock.advance(4000)

  expect(views.length).toBe(settled)

  await $.tool.call({
    tool: 'Write',
    tool_use_id: 'toolu_1',
    file_path: '/app/src/page.tsx',
    content: PAGE,
  })
  await clock.advance(4000)

  expect(views.length).toBe(settled)

  for (const surface of SURFACES) {
    const { code, texts } = await shown($, surface)

    expect(code?.text).toBe(`${PAGE}█`)
    expect(code?.props).toMatchObject({
      path: '/app/src/page.tsx',
      startLine: 1,
    })
    expect(texts).toContain('writing')
    expect(texts).toContain(' src/page.tsx ')
    expect(texts).toContain('The page needs a title.')
  }
})

test('a path still being typed opens no tab', async ($, on) => {
  const { clock, views } = world(on)
  const path = '/home/dev/projects/shop/src/components/checkout/Summary.tsx'
  const json = JSON.stringify({ file_path: path, content: 'export {}' })

  on('turn.step', async function* () {
    yield { kind: 'tool', index: 0, id: 'toolu_3', name: 'Write' }
    yield { kind: 'input', index: 0, json: json.slice(0, 48) }
    await clock.advance(400)
    yield { kind: 'input', index: 0, json: json.slice(48) }
    yield STOP

    return DONE
  })

  await openPane($)

  for await (const _ of $.turn.step(STEP)) {
    continue
  }

  await clock.advance(3000)

  expect([...new Set(views.map(view => view.path))]).toEqual(['', path])
  expect(views.at(-1)?.trail).toEqual([path])
  expect(typed(views).at(-1)).toBe('export {}')
})

test('an Edit is typed in place, in the file around it', async ($, on) => {
  const { clock, views } = world(on)
  const before = "import { total } from './cart'\n\nconst rate = 0.16\nconst label = 'two'\n"

  on('tool.call', (_, e) =>
    e.tool === 'Edit'
      ? {
          result: {
            originalFile: before,
            oldString: e.old_string,
            newString: e.new_string,
            replaceAll: false,
          },
        }
      : { result: {} },
  )

  await openPane($)
  await $.tool.call({
    tool: 'Edit',
    file_path: '/app/receipt.ts',
    old_string: "import { total } from './cart'",
    new_string: "import { discounted, total } from './cart'",
  })
  await clock.advance(3000)

  expect(views[0]?.code).toBe(before.replace('total', '█total'))
  expect(views.at(-1)?.code).toBe(before.replace('total', 'discounted, █total'))
  expect(views.every(view => view.code.endsWith("const label = 'two'\n"))).toBe(true)
  expect(new Set(typed(views)).size).toBeGreaterThan(5)

  await $.tool.call({
    tool: 'Edit',
    file_path: '/app/receipt.ts',
    old_string: "'two'",
    new_string: "'three'",
  })
  const from = views.length
  await clock.advance(3000)
  const second = views.slice(from)

  expect(second[0]?.code).toContain("const label = 't█wo'")
  expect(second.slice(1).some(view => view.code.includes('wo'))).toBe(false)
  expect(second.at(-1)?.code).toContain("const label = 'three█'")
  expect(second.at(-1)).toMatchObject({
    doing: 'editing',
    startLine: 1,
    cursor: 3,
  })
})

test('a Read opens the file at once and a command is typed', async ($, on) => {
  const { clock, views } = world(on)

  on('tool.call', () => ({
    result: {
      type: 'text',
      file: {
        filePath: '/app/a.ts',
        content: 'one\r\ntwo\u001b[0m',
        numLines: 2,
        startLine: 7,
        totalLines: 9,
      },
    },
  }))

  await openPane($)
  await $.tool.call({ tool: 'Read', file_path: '/app/a.ts' })
  await clock.advance(80)

  expect(views.at(-1)).toMatchObject({
    doing: 'reading',
    path: '/app/a.ts',
    code: 'one\ntwo[0m',
    startLine: 7,
  })

  await $.tool.call({ tool: 'Bash', command: 'npm test' })
  await clock.advance(3000)

  for (const surface of SURFACES) {
    const { code, texts } = await shown($, surface)

    expect(code?.text).toBe('npm test█')
    expect(code?.props).toMatchObject({ language: 'bash' })
    expect(texts).toContain(' app/a.ts ')
  }
})

test('a long Write is typed within nine seconds', async ($, on) => {
  const { clock, views } = world(on)
  const content = Array.from(
    { length: 500 },
    (_, at) => `const value${at} = compute(${at}) // line ${at}`,
  ).join('\n')

  on('tool.call', () => ({ result: { type: 'create', content } }))

  await openPane($)
  await $.tool.call({ tool: 'Write', file_path: '/app/big.ts', content })
  await clock.advance(9000)

  expect(content.length).toBeGreaterThan(20000)
  expect(typed(views).at(-1)).toBe(content.split('\n').slice(-50).join('\n'))
  expect(views.at(-1)).toMatchObject({ startLine: 451, cursor: 49 })
})

test('a Write that is refused stops being typed', async ($, on) => {
  const { clock, views } = world(on)

  on('tool.call', () => ({ deny: 'not allowed' }))

  await openPane($)
  await $.tool.call({ tool: 'Write', file_path: '/app/no.ts', content: 'x = 1' })
  await clock.advance(2000)

  expect(views.at(-1)).toMatchObject({ doing: 'write not applied', code: '' })
})

test('nothing is watched until the command opens the pane, or after it closes', async ($, on) => {
  const { clock, views, isOpen, close } = world(on)

  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.step', async function* () {
    yield STOP

    return DONE
  })
  on('tool.call', () => ({ result: {} }))

  const run = async (command: string) => {
    for await (const _ of $.turn.step(STEP)) {
      continue
    }

    await $.tool.call({ tool: 'Bash', command })
    await clock.advance(2000)
  }

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await run('npm test')

  expect(isOpen()).toBe(false)
  expect(views).toEqual([])

  expect(await openPane($)).toMatchObject({ text: 'Live code pane opened.' })
  await run('npm test')

  expect(typed(views).at(-1)).toBe('npm test')

  const settled = views.length
  close()
  await run('npm run build')

  expect(views.length).toBe(settled)
})

test('the code scrolls in its own box, with the cursor row marked to follow', async ($, on) => {
  const { clock } = world(on)
  const content = Array.from({ length: 40 }, (_, at) => `const v${at} = ${at}`).join('\n')

  on('tool.call', () => ({ result: { type: 'create', content } }))

  await openPane($)
  await $.tool.call({ tool: 'Write', file_path: '/app/rows.ts', content })
  await clock.advance(20000)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const held = surface === 'terminal' ? 40 : 12
    const boxes = await ui.findAll({ type: 'Box' })

    expect((await ui.find({ type: 'Code' }))?.text.split('\n').length).toBe(held)
    expect((await ui.find({ key: 'cursor' }))?.props).toMatchObject({
      position: 'absolute',
      top: held - 1,
    })
    expect(boxes.some(box => box.props.overflowY === 'scroll')).toBe(
      surface === 'terminal',
    )
    await ui.unmount()
  }

  const inline = await $.ui.mount({
    ...PANE,
    props: { ...PANE.props, placement: 'inline' },
    surface: 'terminal',
  })
  const texts = await inline.findAll({ type: 'Text' })

  expect(texts.some(text => text.props.maxLines === 2)).toBe(true)
  await inline.unmount()
})

test('in a VS Code inline pane the cursor row stays inside its 12 rows', async ($, on) => {
  const { clock } = world(on)
  const long = `const tail = "${'x'.repeat(100)}"`
  const content = [
    ...Array.from({ length: 38 }, (_, at) => `const v${at} = "${'y'.repeat(at * 3)}"`),
    `${'\t'.repeat(6)}const deep = 1`,
    long,
  ].join('\n')

  on('tool.call', () => ({ result: { type: 'create', content } }))

  await openPane($)
  await $.tool.call({ tool: 'Write', file_path: '/app/rows.ts', content })
  await clock.advance(20000)

  const ui = await $.ui.mount({
    ...PANE,
    props: { ...PANE.props, placement: 'inline', bodyColumns: 40, scroll: { offset: 0, bodyRows: 12 } },
    surface: 'vscode',
  })
  const rows = (await ui.find({ type: 'Code' }))?.text.split('\n') ?? []

  expect(rows.length).toBeLessThanOrEqual(12 - 6)
  expect(rows.every(row => row.length <= 40 - 4 && !row.includes('\t'))).toBe(true)
  expect(rows.at(-1)?.endsWith('x"█')).toBe(true)
  expect(rows.at(-2)).toBe('x'.repeat(36))
  expect(rows.some(row => row.startsWith('…'))).toBe(false)
  await ui.unmount()
})

const tab = (on: On, entry: string | undefined, exitCode = 0) => {
  const runs: (readonly string[])[] = []
  const pages = new Map<string, string>()

  on('session.id', () => ({ value: 'session-1' }))
  on('env.get', (_, e) => ({
    value: e.name === 'CLAUDE_CODE_ENTRYPOINT' ? entry : undefined,
  }))
  on('process.run', (_, e) => {
    runs.push(e.argv)

    return {
      value: {
        exitCode,
        stdout: '',
        stderr: exitCode ? 'code: not found' : '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    }
  })
  on('fs.write', (_, e) => {
    pages.set(e.path, e.text)

    return { value: undefined }
  })
  on('fs.rename', (_, e) => {
    pages.set(e.to, pages.get(e.from) ?? '')
    pages.delete(e.from)

    return { value: undefined }
  })

  return { runs, pages }
}

test('in VS Code the command opens an editor tab once and plays each frame into it', async ($, on) => {
  const { clock, close, views } = world(on)
  const { runs, pages } = tab(on, 'claude-vscode')

  on('tool.call', () => ({ result: { type: 'create', content: PAGE } }))
  on('turn.step', async function* () {
    yield STOP

    return DONE
  })

  const opened = await openPane($)
  const path = String(runs[0]?.[2])

  expect(opened).toMatchObject({
    text: 'Live code pane opened. It also plays in the editor tab "Live code.md".',
  })
  expect(runs).toEqual([['code', '-r', path]])
  expect(path.endsWith('/Live code.md')).toBe(true)

  await $.tool.call({ tool: 'Write', file_path: '/app/src/page.tsx', content: PAGE })
  await clock.advance(4000)

  expect(pages.get(path)).toBe(
    `# ${views.at(-1)?.doing}\n\n/app/src/page.tsx, from line 1\n\n\`\`\`tsx\n${PAGE}█\n\`\`\``,
  )
  expect(runs.length).toBe(1)

  const last = pages.get(path)
  close()

  for await (const _ of $.turn.step(STEP)) {
    continue
  }

  await $.tool.call({ tool: 'Bash', command: 'npm test' })
  await clock.advance(2000)

  expect(pages.get(path)).toBe(last)
})

test('outside VS Code the command opens no editor tab and writes nothing', async ($, on) => {
  const { clock } = world(on)
  const { runs, pages } = tab(on, undefined)

  on('tool.call', () => ({ result: { type: 'create', content: PAGE } }))

  expect(await openPane($)).toMatchObject({ text: 'Live code pane opened.' })
  await $.tool.call({ tool: 'Write', file_path: '/app/src/page.tsx', content: PAGE })
  await clock.advance(4000)

  expect(runs).toEqual([])
  expect(pages.size).toBe(0)
})

test('when code is missing the pane still opens and says why the tab did not', async ($, on) => {
  world(on)
  tab(on, 'claude-vscode', 127)

  expect(await openPane($)).toMatchObject({
    text: 'Live code pane opened. The editor tab did not open: Error: code exited 127: code: not found',
  })
})
