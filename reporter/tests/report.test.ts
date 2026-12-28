import { expect, mock, test, type TestBody } from 'claude-code/testing'

type Engine = Parameters<TestBody>[0]
type On = Parameters<TestBody>[1]
type Sent = { url: string; method: string; body: Record<string, unknown> | undefined; auth: string | undefined; timeoutMs?: number }
type Reply = { status: number; text: string }

// Reports leave through a queue the hooks do not wait for: let it run out before looking.
const settle = async () => {
  for (let i = 0; i < 3000; i++) await Promise.resolve()
}

const ALLOWED = new Set(['sessionId', 'event', 'title', 'project', 'task', 'asks', 'version', 'rested'])
const ALLOWED_TASK = new Set(['id', 'subject', 'activeForm', 'status'])
const SECRETS = ['SECRET PROMPT', 'SECRET DESCRIPTION', 'SECRET REPLY', 'SECRET OUTPUT']

// Nothing sits beneath the plugin: these hooks stand for the engine (its store, network and classic events).
// `replies` answers a "METHOD /path" the server would; anything else gets `status`.
// The first `fails` requests get no answer in time.
function engine(on: On, stored: string | undefined, status = 204, replies: Record<string, Reply> = {}, fails = 0) {
  const sent: Sent[] = []
  const store = new Map<string, unknown>(stored ? [['deviceToken', stored]] : [])
  on('classic.SessionStart', () => ({}))
  on('classic.UserPromptSubmit', () => ({}))
  on('session.id', () => ({ value: 's-1' }))
  on('tool.call', () => ({ result: {} }))
  on('classic.PostToolUse', () => ({}))
  on('classic.Notification', () => ({}))
  on('classic.Stop', () => ({}))
  on('classic.Interrupt', () => ({}))
  on('classic.StopFailure', () => ({}))
  on('session.state', (_, e) => ({ status: e.status }))
  on('classic.SessionEnd', () => ({}))
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('store.set', (_, e) => {
    store.set(e.key, e.value)
    return { value: { isSet: true, version: 1 } }
  })
  on('store.delete', (_, e) => {
    store.delete(e.key)
    return { value: { isDeleted: true, version: 2 } }
  })
  on('ui.toast', () => ({ value: undefined }))
  on('session.waitUntil', () => ({ value: undefined }))
  on('clock.sleep', () => ({ value: undefined }))
  on('clock.after', () => ({ value: undefined }))
  on('clock.now', () => ({ value: 1_800_000_000_000 }))
  on('env.get', (_, e) => ({ value: e.name === 'COMPUTERNAME' ? 'HOME-PC' : undefined }))
  on('clock.every', () => {
    throw new Error('no heartbeat here') // refused, which ends it: they have their own tests (computer)
  })
  on('http.fetch', (_, e) => {
    const headers = (e.init?.headers ?? {}) as Record<string, string>
    const body = typeof e.init?.body === 'string' ? JSON.parse(e.init.body) : undefined
    const method = e.init?.method ?? 'GET'
    sent.push({ url: e.url, method, body, auth: headers.authorization, timeoutMs: e.init?.timeoutMs })
    if (sent.length <= fails) throw new Error('timed out')
    const reply = replies[`${method} ${e.url.replace('https://runlight.michalszustak.pl', '')}`]
    if (reply) return { value: { status: reply.status, ok: reply.status < 300, headers: {}, text: reply.text } }
    const text = e.url.endsWith('/api/pair/claim') ? JSON.stringify({ deviceToken: 'rld_new' }) : ''
    return { value: { status, ok: status < 300, headers: {}, text } }
  })
  return { sent, store }
}

const MINUTE = 60_000
const T0 = 1_800_000_000_000

/**
 * A computer over time: the clock and the shared store in memory, a server that asks for a sign of life every
 * `server.alive` seconds (none: a server from before it asked) and answers `server.status`.
 */
async function computer($: Engine, on: On, entries: Record<string, unknown> = {}, alive: number | undefined = 600) {
  const clock = mock.clock(on, { now: T0 })
  // The shared store as the engine keeps it: each write gives its key a new version (mock.store hides what it holds).
  const store = new Map<string, unknown>(Object.entries({ deviceToken: 'rld_test', ...entries }))
  const versions = new Map<string, number>([...store.keys()].map(key => [key, 1]))
  let writes = 1
  on('store.keys', () => ({ value: [...store.keys()] }))
  on('store.get', (_, e) => ({ value: store.get(e.key), ...(e.isVersioned ? { version: versions.get(e.key) ?? 0 } : {}) }) as never)
  const write = (key: string, value: unknown) => {
    store.set(key, value)
    versions.set(key, ++writes)
  }
  on('store.set', (_, e) => {
    const isSet = e.ifVersion === undefined || e.ifVersion === (versions.get(e.key) ?? 0)
    if (isSet) write(e.key, e.value)
    return { value: { isSet, version: versions.get(e.key) ?? 0 } }
  })
  on('store.delete', (_, e) => {
    store.delete(e.key)
    versions.delete(e.key)
    return { value: { isDeleted: true, version: 0 } }
  })
  const server: { alive: number | undefined; status: number } = { alive, status: 204 }
  const sent: { at: number; body: Record<string, unknown> }[] = []
  on('command.register', () => ({ value: { command: 'runlight-pair' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('classic.SessionStart', () => ({}))
  on('classic.UserPromptSubmit', () => ({}))
  on('classic.Notification', () => ({}))
  on('classic.Stop', () => ({}))
  on('classic.Interrupt', () => ({}))
  on('classic.SessionEnd', () => ({}))
  on('session.state', (_, e) => ({ status: e.status }))
  on('session.id', () => ({ value: 's-1' }))
  on('session.waitUntil', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('http.fetch', (_, e) => {
    sent.push({ at: (clock.now() - T0) / MINUTE, body: JSON.parse(String(e.init?.body)) })
    const headers: Record<string, string> = server.alive === undefined ? {} : { 'runlight-alive': String(server.alive) }
    const status = server.alive === undefined && 'sessions' in (sent.at(-1)?.body ?? {}) ? 400 : server.status
    return { value: { status, ok: status < 300, headers, text: '' } }
  })
  const base = { session_id: 's-1', cwd: 'Z:\\w\\p', transcript_path: '' }
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.classic.SessionStart({ ...base, source: 'startup' } as never)
  await clock.settle()
  const beats = () => sent.filter(x => x.body.event === 'alive').map(x => [Math.round(x.at), x.body.sessions ?? x.body.sessionId])
  const open = () => [...store.keys()].filter(key => key.startsWith('open:')).sort()
  return { clock, server, sent, beats, base, write, open }
}

async function runSession($: Engine) {
  const base = { session_id: 's-1', cwd: 'Z:\\work\\my-project', transcript_path: 'C:\\t.jsonl' }
  await $.classic.SessionStart({ ...base, source: 'startup', session_title: 'Fix the login' })
  await $.classic.UserPromptSubmit({ ...base, prompt: 'SECRET PROMPT', session_title: 'Fix the login' })
  await $.classic.PostToolUse({
    ...base,
    tool_name: 'TaskCreate',
    tool_use_id: 'u1',
    tool_input: { subject: 'Write tests', description: 'SECRET DESCRIPTION', activeForm: 'Writing tests' },
    tool_response: { task: { id: '1', subject: 'Write tests' } },
  })
  await $.classic.PostToolUse({
    ...base,
    tool_name: 'TaskUpdate',
    tool_use_id: 'u2',
    tool_input: { taskId: '1', status: 'completed', description: 'SECRET DESCRIPTION' },
    tool_response: { success: true },
  })
  await $.classic.PostToolUse({
    ...base,
    tool_name: 'Bash',
    tool_use_id: 'u3',
    tool_input: { command: 'ls' },
    tool_response: { stdout: 'SECRET OUTPUT' },
  })
  await $.classic.Notification({ ...base, message: 'Claude needs your permission', notification_type: 'permission_prompt' })
  await $.classic.Notification({ ...base, message: 'Waiting', notification_type: 'idle_prompt' })
  await $.classic.Stop({ ...base, stop_hook_active: false, last_assistant_message: 'SECRET REPLY' })
  await $.classic.SessionEnd({ ...base, reason: 'prompt_input_exit' })
}

test('a paired computer reports each event with the contract fields only', async ($, on) => {
  const { sent } = engine(on, 'rld_test')
  await runSession($)

  await settle()
  expect(sent.map(s => s.body?.event)).toEqual(['start', 'prompt', 'task', 'task', 'permission', 'stop', 'end'])
  for (const { url, body, auth } of sent) {
    expect(url).toBe('https://runlight.michalszustak.pl/api/events')
    expect(auth).toBe('Bearer rld_test')
    expect(Object.keys(body ?? {}).every(k => ALLOWED.has(k))).toBe(true)
    const task = body?.task as Record<string, unknown> | undefined
    if (task) expect(Object.keys(task).every(k => ALLOWED_TASK.has(k))).toBe(true)
  }
  const everything = JSON.stringify(sent)
  for (const secret of SECRETS) expect(everything.includes(secret)).toBe(false)

  await settle()
  expect(sent[0]?.body).toEqual({ sessionId: 's-1', event: 'start', title: 'Fix the login', project: 'my-project', version: '0.8.2' })
  expect(sent[2]?.body?.task).toEqual({ id: '1', subject: 'Write tests', activeForm: 'Writing tests' })
  expect(sent[3]?.body?.task).toEqual({ id: '1', status: 'completed' })
})

test('an unpaired computer sends nothing', async ($, on) => {
  const { sent } = engine(on, undefined)
  await runSession($)
  await settle()
  expect(sent).toEqual([])
})

test('pairing stores the token the server returns', async ($, on) => {
  const { sent, store } = engine(on, undefined, 200)
  on('command.register', () => ({ value: { command: 'runlight-pair' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const result = await command($, 'runlight-pair', ' k7q-f2m ')
  await settle()
  expect(result.text).toBe('Paired: this computer now reports its sessions to Runlight.')
  expect(sent[0]?.url).toBe('https://runlight.michalszustak.pl/api/pair/claim')
  expect(sent[0]?.body).toEqual({ code: 'k7q-f2m', name: 'HOME-PC', source: 'claude', version: '0.8.2' })
  expect(sent[0]?.auth).toBe(undefined)
  expect(store.get('deviceToken')).toBe('rld_new')
})

const command = ($: Engine, name: string, args: string) =>
  $.command.run({ command: name, args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })

test('a paired computer pairing again sends its token and the typed name, and keeps its token', async ($, on) => {
  const { sent, store } = engine(on, 'rld_old', 200, {
    'POST /api/pair/claim': { status: 200, text: JSON.stringify({ deviceToken: 'rld_old' }) },
  })
  const result = await command($, 'runlight-pair', 'K7Q F2M  Work laptop ')
  await settle()
  expect(sent[0]?.auth).toBe('Bearer rld_old')
  expect(sent[0]?.body).toEqual({ code: 'K7Q F2M', name: 'Work laptop', source: 'claude', version: '0.8.2' })
  expect(result.text).toBe('Paired: this computer now reports to that phone as well; /runlight-phones lists them all.')
  expect(store.get('deviceToken')).toBe('rld_old')
})

test('/runlight-phones lists the phones and unpairs the one named by its number', async ($, on) => {
  const list = [
    { id: 'aaa', name: 'Galaxy S23+', pairedAt: new Date(2026, 11, 17, 9, 5).getTime() },
    { id: 'bbb', name: 'Galaxy Z Fold8', pairedAt: new Date(2026, 11, 17, 21, 40).getTime() },
  ]
  const { sent, store } = engine(on, 'rld_pc', 204, { 'GET /api/phones': { status: 200, text: JSON.stringify({ phones: list }) } })
  await settle()
  expect((await command($, 'runlight-phones', '')).text).toBe(
    'Phones this computer reports to:\n1. Galaxy S23+, paired 2026-12-17 09:05\n2. Galaxy Z Fold8, paired 2026-12-17 21:40\nUnpair one with /runlight-phones remove NUMBER.',
  )
  await settle()
  expect((await command($, 'runlight-phones', 'remove 3')).text).toBe('There is no phone 3; /runlight-phones lists them.')
  expect((await command($, 'runlight-phones', 'remove 2')).text).toBe('Unpaired Galaxy Z Fold8.')
  expect(sent.at(-1)).toMatchObject({ method: 'DELETE', url: 'https://runlight.michalszustak.pl/api/phones', body: { id: 'bbb' }, auth: 'Bearer rld_pc' })
  expect(store.get('deviceToken')).toBe('rld_pc')
})

test('unpairing the last phone, or a token the server no longer knows, leaves the computer unpaired', async ($, on) => {
  const one = [{ id: 'aaa', name: 'Galaxy S23+', pairedAt: 0 }]
  const { store } = engine(on, 'rld_pc', 204, { 'GET /api/phones': { status: 200, text: JSON.stringify({ phones: one }) } })
  await settle()
  expect((await command($, 'runlight-phones', 'remove 1')).text).toBe(
    'Unpaired Galaxy S23+. It was the last phone, so this computer is no longer paired.',
  )
  await settle()
  expect(store.has('deviceToken')).toBe(false)
  expect((await command($, 'runlight-phones', '')).text).toBe('Not paired: in the Runlight app tap Pair, then type /runlight-pair CODE.')
})

test('a computer whose token was revoked learns it from /runlight-phones', async ($, on) => {
  const { store } = engine(on, 'rld_gone', 401)
  await settle()
  expect((await command($, 'runlight-phones', '')).text).toBe(
    'This computer is no longer paired. Not paired: in the Runlight app tap Pair, then type /runlight-pair CODE.',
  )
  await settle()
  expect(store.has('deviceToken')).toBe(false)
})

test('a revoked token is forgotten', async ($, on) => {
  const { store } = engine(on, 'rld_old', 401)
  await $.classic.Stop({ session_id: 's-1', cwd: '/', transcript_path: '/t', stop_hook_active: false })
  await settle()
  expect(store.has('deviceToken')).toBe(false)
})

test('a question or a plan to approve reports "question", its answer "prompt", and no question text', async ($, on) => {
  const { sent } = engine(on, 'rld_test')
  const base = { session_id: 's-1', cwd: 'Z:\\work\\my-project', transcript_path: 'C:\\t.jsonl' }
  for (const tool_name of ['AskUserQuestion', 'ExitPlanMode']) {
    const tool_input = { questions: [{ question: 'SECRET QUESTION' }], plan: 'SECRET PLAN' }
    await $.tool.call({ tool: tool_name, ...tool_input } as never)
    await $.classic.PostToolUse({ ...base, tool_name, tool_use_id: 'q', tool_input, tool_response: { answers: 'SECRET ANSWER' } })
  }
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  await settle()
  expect(sent.map(x => x.body?.event)).toEqual(['question', 'prompt', 'question', 'prompt'])
  const everything = JSON.stringify(sent)
  for (const secret of ['SECRET QUESTION', 'SECRET PLAN', 'SECRET ANSWER']) expect(everything.includes(secret)).toBe(false)
})

test('a heartbeat goes out only when the server has not heard from the session for as long as it asked', async ($, on) => {
  const { clock, sent, beats, base } = await computer($, on)
  await clock.advance(21 * MINUTE)
  expect(beats()).toEqual([[10, ['s-1']], [20, ['s-1']]])
  await clock.advance(6 * MINUTE)
  await $.classic.UserPromptSubmit({ ...base, prompt: 'x' } as never) // at 27: the next is due from 37 on, so at 40
  await clock.advance(14 * MINUTE)
  expect(beats().slice(2)).toEqual([[40, ['s-1']]])
  expect(sent.filter(x => x.body.event === 'alive').every(x => Object.keys(x.body).length === 2)).toBe(true)
})

test('the server sets how often: slower, faster, and each session for itself when it asks for nothing', async ($, on) => {
  const { clock, server, beats } = await computer($, on, {}, 1800)
  await clock.advance(61 * MINUTE)
  expect(beats()).toEqual([[30, ['s-1']], [60, ['s-1']]])
  server.alive = undefined // an older server is back, and refuses the next one: the session speaks for itself from then on
  await clock.advance(60 * MINUTE)
  expect(beats().slice(2)).toEqual([[90, ['s-1']], [95, 's-1'], [105, 's-1'], [115, 's-1']])
  server.alive = 600
  await clock.advance(20 * MINUTE)
  expect(beats().slice(6)).toEqual([[125, 's-1'], [135, ['s-1']]])
})

test('one heartbeat speaks for every open session of the computer, and a record left behind goes', async ($, on) => {
  const { clock, beats, write, open } = await computer($, on, {
    'open:s-2': { tick: T0 - MINUTE, heard: T0 - 3 * MINUTE },
    'open:gone': { tick: T0 - 60 * MINUTE, heard: T0 - 60 * MINUTE },
    'open:broken': 'x',
  })
  // s-2 looks in as another process would; it was last heard from 3 minutes before this session started.
  for (let i = 0; i < 4; i++) {
    await clock.advance(5 * MINUTE)
    write('open:s-2', { tick: clock.now() - MINUTE, heard: T0 - 3 * MINUTE })
  }
  const [first, ...rest] = beats()
  expect(first?.[0]).toBe(10)
  expect([...(first?.[1] as string[])].sort()).toEqual(['s-1', 's-2'])
  expect(rest.map(x => x[0])).toEqual([20])
  expect(open()).toEqual(['open:s-1', 'open:s-2'])
})

test('another session having sent the heartbeat, this one sends none, unless it was left out', async ($, on) => {
  const { clock, beats, write } = await computer($, on)
  await clock.advance(9 * MINUTE)
  write('beat', { at: clock.now(), sessions: ['s-1', 's-2'] })
  await clock.advance(9 * MINUTE)
  expect(beats()).toEqual([])
  write('beat', { at: clock.now(), sessions: ['s-2'] })
  await clock.advance(3 * MINUTE)
  expect(beats()).toEqual([[20, ['s-1']]])
})

test('after the computer slept, one heartbeat brings back all its sessions', async ($, on) => {
  const { clock, beats, write } = await computer($, on)
  await clock.advance(5 * MINUTE)
  // Asleep for eight hours: no session looked in meanwhile, so both records are as old.
  write('open:s-1', { tick: T0 - 480 * MINUTE, heard: T0 - 480 * MINUTE })
  write('open:s-2', { tick: T0 - 482 * MINUTE, heard: T0 - 490 * MINUTE })
  await clock.advance(5 * MINUTE)
  expect(beats().map(x => [x[0], [...(x[1] as string[])].sort()])).toEqual([[10, ['s-1', 's-2']]])
})

test('a heartbeat the server did not take is tried again at the next look', async ($, on) => {
  const { clock, server, beats } = await computer($, on)
  server.status = 503
  await clock.advance(11 * MINUTE)
  server.status = 204
  await clock.advance(5 * MINUTE)
  expect(beats().map(x => x[0])).toEqual([10, 10, 15])
})

test('a state the server already has is not sent again for ten minutes', async ($, on) => {
  const { clock, sent, base } = await computer($, on)
  const permission = () => $.classic.Notification({ ...base, message: 'x', notification_type: 'permission_prompt' } as never)
  const prompt = (session_title?: string) => $.classic.UserPromptSubmit({ ...base, prompt: 'x', session_title } as never)
  const events = async () => {
    await clock.settle()
    return sent.splice(0).map(x => x.body.event)
  }
  await events()
  for (let i = 0; i < 5; i++) await permission()
  expect(await events()).toEqual(['permission'])
  for (const title of ['Fix', 'Fix', undefined, 'Fix the login']) await prompt(title)
  expect(await events()).toEqual(['prompt', 'prompt'])
  await $.classic.Stop({ ...base, stop_hook_active: false, last_assistant_message: 'Done.' } as never)
  await $.classic.Stop({ ...base, stop_hook_active: false, last_assistant_message: 'Shall I?' } as never)
  expect(await events()).toEqual(['stop', 'stop'])
  await permission()
  await events()
  await clock.advance(11 * MINUTE)
  await events()
  await permission()
  expect(await events()).toEqual(['permission'])
})

test('a report lost on the way is not taken for one the server has', async ($, on) => {
  const { clock, server, sent, base } = await computer($, on)
  server.status = 503
  await $.classic.UserPromptSubmit({ ...base, prompt: 'x' } as never)
  await clock.advance(MINUTE)
  server.status = 204
  sent.splice(0)
  await $.classic.UserPromptSubmit({ ...base, prompt: 'x' } as never)
  await clock.settle()
  expect(sent.map(x => x.body.event)).toEqual(['prompt'])
})

test('the session after /clear starts afresh, the one before it is no longer open', async ($, on) => {
  const { clock, sent, base, open } = await computer($, on)
  await $.classic.UserPromptSubmit({ ...base, prompt: 'x', session_title: 'Old' } as never)
  await $.classic.SessionEnd({ ...base, reason: 'clear' } as never)
  await $.classic.SessionStart({ ...base, session_id: 's-9', source: 'clear' } as never)
  await $.classic.UserPromptSubmit({ ...base, session_id: 's-9', prompt: 'x', session_title: 'Old' } as never)
  await clock.settle()
  expect(sent.map(x => [x.body.sessionId, x.body.event])).toEqual([['s-1', 'start'], ['s-1', 'prompt'], ['s-1', 'end'], ['s-9', 'start'], ['s-9', 'prompt']])
  expect(open()).toEqual(['open:s-9'])
})

test('a turn ending on a wrap-up card that asks reports "question" at its end, with no card text', async ($, on) => {
  const { sent } = engine(on, 'rld_test')
  const base = { session_id: 's-1', cwd: 'Z:\\w\\p', transcript_path: 'C:\\t.jsonl' }
  await $.tool.call({ tool: 'mcp__ccd_turn__wrap_up', recap: 'SECRET RECAP', ask: 'SECRET ASK?', actions: [{ label: 'SECRET' }] } as never)
  await $.classic.Stop({ ...base, stop_hook_active: false, last_assistant_message: 'Done.' })
  await $.tool.call({ tool: 'mcp__ccd_turn__wrap_up', recap: 'SECRET RECAP' } as never)
  await $.classic.Stop({ ...base, stop_hook_active: false, last_assistant_message: 'Done.' })
  await settle()
  expect(sent.map(x => x.body)).toEqual([
    { sessionId: 's-1', event: 'question', project: 'p' },
    { sessionId: 's-1', event: 'stop', project: 'p' },
  ])
  await settle()
  expect(JSON.stringify(sent).includes('SECRET')).toBe(false)
})

test('with no title from the hook, the transcript\'s latest title is sent, the user\'s own before Claude\'s', async ($, on) => {
  const { sent } = engine(on, 'rld_test')
  const transcripts: Record<string, string> = {
    'C:\\ai.jsonl': '{"type":"user","message":"SECRET PROMPT"}\n{"type":"ai-title","aiTitle":"Old","sessionId":"s"}\n{"type":"ai-title","aiTitle":"HA \\"home\\"","sessionId":"s"}\n',
    'C:\\both.jsonl': '{"type":"custom-title","customTitle":"Mine","sessionId":"s"}\n{"type":"ai-title","aiTitle":"Claude\'s","sessionId":"s"}\n',
  }
  on('fs.stat', (_, e) => ({ value: { kind: 'file', size: transcripts[e.path]?.length ?? 0, mtimeMs: 0 } as never }))
  on('fs.read', (_, e) => ({ value: transcripts[e.path] ?? '' }))
  const base = { session_id: 's-1', cwd: 'Z:\\w\\p' }
  await $.classic.UserPromptSubmit({ ...base, transcript_path: 'C:\\ai.jsonl', prompt: 'SECRET PROMPT' })
  await $.classic.UserPromptSubmit({ ...base, transcript_path: 'C:\\both.jsonl', prompt: 'x' })
  await $.classic.UserPromptSubmit({ ...base, transcript_path: 'C:\\both.jsonl', prompt: 'x', session_title: 'Given' })
  await settle()
  expect(sent.map(x => x.body?.title)).toEqual(['HA "home"', 'Mine', 'Given'])
  expect(JSON.stringify(sent).includes('SECRET')).toBe(false)
})

test('a reply ending on a question sends only asks: true with the turn end', async ($, on) => {
  const { sent } = engine(on, 'rld_test')
  const base = { session_id: 's-1', cwd: 'Z:\\w\\p', transcript_path: 'C:\\t.jsonl' }
  await $.classic.Stop({ ...base, stop_hook_active: false, last_assistant_message: 'SECRET work done.\n\n**Shall I push the SECRET commits?**\n' })
  await $.classic.Stop({ ...base, stop_hook_active: false, last_assistant_message: 'Is it? SECRET Done.' })
  await settle()
  expect(sent.map(x => x.body)).toEqual([
    { sessionId: 's-1', event: 'stop', project: 'p', asks: true },
    { sessionId: 's-1', event: 'stop', project: 'p' },
  ])
})

test('a turn that ends with background work still running reports "background", and nothing of the work', async ($, on) => {
  const { sent } = engine(on, 'rld_test')
  const base = { session_id: 's-1', cwd: 'Z:\\w\\p', transcript_path: 'C:\\t.jsonl' }
  const running = [{ id: 'b1', type: 'shell', status: 'running', description: 'SECRET DESCRIPTION', command: 'SECRET COMMAND' }]
  await $.classic.Stop({ ...base, stop_hook_active: false, last_assistant_message: 'Waiting.', background_tasks: running } as never)
  await $.classic.Stop({ ...base, stop_hook_active: false, last_assistant_message: 'Done.', background_tasks: [] } as never)
  await settle()
  expect(sent.map(x => x.body?.event)).toEqual(['background', 'stop'])
  expect(JSON.stringify(sent).includes('SECRET')).toBe(false)
})

test('a report the server does not answer in time is tried once more, given longer', async ($, on) => {
  const { sent } = engine(on, 'rld_test', 204, {}, 1)
  await $.classic.UserPromptSubmit({ session_id: 's-1', cwd: 'Z:\\w\\p', transcript_path: '', prompt: 'x' } as never)
  await settle()
  expect(sent.map(x => [x.body?.event, x.timeoutMs])).toEqual([['prompt', 5000], ['prompt', 10000]])
})

test('/runlight-log keeps the last reports only once turned on, with no session content', async ($, on) => {
  const { store } = engine(on, 'rld_test', 204, {}, 1)
  const prompt = { session_id: 's-12345678-abc', cwd: 'Z:\\w\\p', transcript_path: '', prompt: 'SECRET PROMPT' }
  await $.classic.UserPromptSubmit(prompt as never)
  await settle()
  expect(store.get('log')).toBe(undefined)
  expect((await $.command.run({ command: 'runlight-log', args: 'on' } as never))?.text).toContain('on')
  await $.classic.UserPromptSubmit({ ...prompt, session_title: 'SECRET TITLE' } as never)
  await $.classic.UserPromptSubmit({ ...prompt, session_title: 'SECRET TITLE' } as never)
  await settle()
  const shown = (await $.command.run({ command: 'runlight-log', args: '' } as never))?.text ?? ''
  expect(shown).toContain('prompt s-123456: 204')
  expect(shown).toContain('prompt s-123456: nothing new, not sent')
  expect(shown.includes('SECRET')).toBe(false)
  await $.command.run({ command: 'runlight-log', args: 'off' } as never)
  expect(store.get('log')).toBe(undefined)
})

test('a turn cut short, by an interrupt or an API error, reports its end; a subagent\'s error does not', async ($, on) => {
  const { sent } = engine(on, 'rld_test')
  const base = { session_id: 's-1', cwd: 'Z:\\w\\p', transcript_path: 'C:\\t.jsonl' }
  const prompt = () => $.classic.UserPromptSubmit({ ...base, transcript_path: '', prompt: 'x' } as never)
  await prompt()
  await $.classic.Interrupt({ ...base, source: 'user', reason: 'stop' } as never)
  await prompt()
  await $.classic.StopFailure({ ...base, error: 'overloaded', error_details: 'SECRET DETAILS', last_assistant_message: 'SECRET REPLY' } as never)
  await prompt()
  await $.classic.StopFailure({ ...base, agent_id: 'a1', error: 'overloaded' } as never)
  await settle()
  const [prompted, stopped] = ['prompt', 'stop'].map(event => ({ sessionId: 's-1', event, project: 'p' }))
  expect(sent.map(x => x.body)).toEqual([prompted, stopped, prompted, stopped, prompted])
})

test('a compaction in the middle of a turn reports nothing', async ($, on) => {
  const { sent } = engine(on, 'rld_test')
  const base = { session_id: 's-1', cwd: 'Z:\\w\\p', transcript_path: '' }
  await $.classic.SessionStart({ ...base, source: 'compact' } as never)
  await $.classic.SessionStart({ ...base, source: 'resume' } as never)
  await settle()
  expect(sent.map(x => x.body?.event)).toEqual(['start'])
})

test('an answered permission reports "prompt" once the work lasts, and only after a permission was reported', async ($, on) => {
  const { clock, sent, base } = await computer($, on)
  const state = (status: string) => $.session.state({ status } as never)
  const permission = () => $.classic.Notification({ ...base, message: 'x', notification_type: 'permission_prompt' } as never)
  await state('busy')
  await permission()
  await state('waiting')
  await state('busy')
  await state('busy')
  await clock.advance(4000)
  // Answered, and the next one comes within a second: still waiting for a permission, nothing to tell.
  await permission()
  await state('busy')
  await clock.advance(1000)
  await permission()
  await clock.advance(10_000)
  await $.classic.Interrupt({ ...base, source: 'user', reason: 'permission_denied' } as never)
  await state('busy')
  await clock.advance(10_000)
  expect(sent.map(x => x.body.event)).toEqual(['start', 'permission', 'prompt', 'permission', 'stop'])
})

test('only a resumed session tells how long ago its last reply ended', async ($, on) => {
  const { sent } = engine(on, 'rld_test')
  const base = { session_id: 's-1', cwd: 'Z:\\w\\p', transcript_path: '', seconds_since_last_response: 540.4 }
  for (const source of ['startup', 'fork', 'resume']) await $.classic.SessionStart({ ...base, source } as never)
  await $.classic.SessionStart({ ...base, source: 'resume', seconds_since_last_response: undefined } as never)
  await settle()
  expect(sent.map(x => x.body?.rested)).toEqual([undefined, undefined, 540, undefined])
})

test('a deleted task is reported as deleted', async ($, on) => {
  const { sent } = engine(on, 'rld_test')
  const base = { session_id: 's-1', cwd: 'Z:\\w\\p', transcript_path: '' }
  await $.classic.PostToolUse({ ...base, tool_name: 'TaskUpdate', tool_use_id: 'u', tool_input: { taskId: '4', status: 'deleted' }, tool_response: {} })
  await settle()
  expect(sent.map(x => x.body?.task)).toEqual([{ id: '4', status: 'deleted' }])
})
