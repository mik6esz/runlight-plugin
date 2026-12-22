import { expect, test, type TestBody } from 'claude-code/testing'

type Engine = Parameters<TestBody>[0]
type On = Parameters<TestBody>[1]
type Sent = { url: string; method: string; body: Record<string, unknown> | undefined; auth: string | undefined; timeoutMs?: number }
type Reply = { status: number; text: string }

// Reports leave through a queue the hooks do not wait for: let it run out before looking.
const settle = async () => {
  for (let i = 0; i < 500; i++) await Promise.resolve()
}

const ALLOWED = new Set(['sessionId', 'event', 'title', 'project', 'task', 'asks', 'version', 'rested'])
const ALLOWED_TASK = new Set(['id', 'subject', 'activeForm', 'status'])
const SECRETS = ['SECRET PROMPT', 'SECRET DESCRIPTION', 'SECRET REPLY', 'SECRET OUTPUT']

// Nothing sits beneath the plugin: these hooks stand for the engine (its store, network and classic events).
// `replies` answers a "METHOD /path" the server would; anything else gets `status`.
// The first `fails` requests get no answer in time.
function engine(on: On, stored: string | undefined, status = 204, beats = 0, replies: Record<string, Reply> = {}, fails = 0) {
  const sent: Sent[] = []
  const periods: number[] = []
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
  on('env.get', (_, e) => ({ value: e.name === 'COMPUTERNAME' ? 'HOME-PC' : undefined }))
  // The heartbeat's interval: the first `beats` periods pass at once, the next is refused, which ends it.
  on('clock.every', (_, e) => {
    periods.push(e.ms)
    if (periods.length > beats) throw new Error('no more periods')
    return { value: undefined }
  })
  on('http.fetch', (_, e) => {
    const headers = (e.init?.headers ?? {}) as Record<string, string>
    const body = typeof e.init?.body === 'string' ? JSON.parse(e.init.body) : undefined
    const method = e.init?.method ?? 'GET'
    sent.push({ url: e.url, method, body, auth: headers.authorization, timeoutMs: e.init?.timeoutMs })
    if (sent.length <= fails) throw new Error('timed out')
    const reply = replies[`${method} ${e.url.replace('https://runlight.vercel.app', '')}`]
    if (reply) return { value: { status: reply.status, ok: reply.status < 300, headers: {}, text: reply.text } }
    const text = e.url.endsWith('/api/pair/claim') ? JSON.stringify({ deviceToken: 'rld_new' }) : ''
    return { value: { status, ok: status < 300, headers: {}, text } }
  })
  return { sent, store, periods }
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
    expect(url).toBe('https://runlight.vercel.app/api/events')
    expect(auth).toBe('Bearer rld_test')
    expect(Object.keys(body ?? {}).every(k => ALLOWED.has(k))).toBe(true)
    const task = body?.task as Record<string, unknown> | undefined
    if (task) expect(Object.keys(task).every(k => ALLOWED_TASK.has(k))).toBe(true)
  }
  const everything = JSON.stringify(sent)
  for (const secret of SECRETS) expect(everything.includes(secret)).toBe(false)

  await settle()
  expect(sent[0]?.body).toEqual({ sessionId: 's-1', event: 'start', title: 'Fix the login', project: 'my-project', version: '0.7.1' })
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
  expect(sent[0]?.url).toBe('https://runlight.vercel.app/api/pair/claim')
  expect(sent[0]?.body).toEqual({ code: 'k7q-f2m', name: 'HOME-PC', source: 'claude', version: '0.7.1' })
  expect(sent[0]?.auth).toBe(undefined)
  expect(store.get('deviceToken')).toBe('rld_new')
})

const command = ($: Engine, name: string, args: string) =>
  $.command.run({ command: name, args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })

test('a paired computer pairing again sends its token and the typed name, and keeps its token', async ($, on) => {
  const { sent, store } = engine(on, 'rld_old', 200, 0, {
    'POST /api/pair/claim': { status: 200, text: JSON.stringify({ deviceToken: 'rld_old' }) },
  })
  const result = await command($, 'runlight-pair', 'K7Q F2M  Work laptop ')
  await settle()
  expect(sent[0]?.auth).toBe('Bearer rld_old')
  expect(sent[0]?.body).toEqual({ code: 'K7Q F2M', name: 'Work laptop', source: 'claude', version: '0.7.1' })
  expect(result.text).toBe('Paired: this computer now reports to that phone as well; /runlight-phones lists them all.')
  expect(store.get('deviceToken')).toBe('rld_old')
})

test('/runlight-phones lists the phones and unpairs the one named by its number', async ($, on) => {
  const list = [
    { id: 'aaa', name: 'Galaxy S23+', pairedAt: new Date(2026, 11, 17, 9, 5).getTime() },
    { id: 'bbb', name: 'Galaxy Z Fold8', pairedAt: new Date(2026, 11, 17, 21, 40).getTime() },
  ]
  const { sent, store } = engine(on, 'rld_pc', 204, 0, { 'GET /api/phones': { status: 200, text: JSON.stringify({ phones: list }) } })
  await settle()
  expect((await command($, 'runlight-phones', '')).text).toBe(
    'Phones this computer reports to:\n1. Galaxy S23+, paired 2026-12-17 09:05\n2. Galaxy Z Fold8, paired 2026-12-17 21:40\nUnpair one with /runlight-phones remove NUMBER.',
  )
  await settle()
  expect((await command($, 'runlight-phones', 'remove 3')).text).toBe('There is no phone 3; /runlight-phones lists them.')
  expect((await command($, 'runlight-phones', 'remove 2')).text).toBe('Unpaired Galaxy Z Fold8.')
  expect(sent.at(-1)).toMatchObject({ method: 'DELETE', url: 'https://runlight.vercel.app/api/phones?id=bbb', auth: 'Bearer rld_pc' })
  expect(store.get('deviceToken')).toBe('rld_pc')
})

test('unpairing the last phone, or a token the server no longer knows, leaves the computer unpaired', async ($, on) => {
  const one = [{ id: 'aaa', name: 'Galaxy S23+', pairedAt: 0 }]
  const { store } = engine(on, 'rld_pc', 204, 0, { 'GET /api/phones': { status: 200, text: JSON.stringify({ phones: one }) } })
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

test('an open session sends a heartbeat with its id alone, every ten minutes', async ($, on) => {
  const { sent, periods } = engine(on, 'rld_test', 204, 1)
  on('command.register', () => ({ value: { command: 'runlight-pair' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  // The beats run off the start hook: let their promise chains settle.
  for (let i = 0; i < 200; i++) await Promise.resolve()
  await settle()
  expect(periods[0]).toBe(600_000)
  expect(sent.map(x => x.body)).toEqual([{ sessionId: 's-1', event: 'alive' }])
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
  const { sent } = engine(on, 'rld_test', 204, 0, {}, 1)
  await $.classic.UserPromptSubmit({ session_id: 's-1', cwd: 'Z:\\w\\p', transcript_path: '', prompt: 'x' } as never)
  await settle()
  expect(sent.map(x => [x.body?.event, x.timeoutMs])).toEqual([['prompt', 5000], ['prompt', 10000]])
})

test('/runlight-log keeps the last reports only once turned on, with no session content', async ($, on) => {
  const { store } = engine(on, 'rld_test', 204, 0, {}, 1)
  const prompt = { session_id: 's-12345678-abc', cwd: 'Z:\\w\\p', transcript_path: '', prompt: 'SECRET PROMPT' }
  await $.classic.UserPromptSubmit(prompt as never)
  await settle()
  expect(store.get('log')).toBe(undefined)
  expect((await $.command.run({ command: 'runlight-log', args: 'on' } as never))?.text).toContain('on')
  await $.classic.UserPromptSubmit(prompt as never)
  await settle()
  const shown = (await $.command.run({ command: 'runlight-log', args: '' } as never))?.text ?? ''
  expect(shown).toContain('prompt s-123456: 204')
  expect(shown.includes('SECRET')).toBe(false)
  await $.command.run({ command: 'runlight-log', args: 'off' } as never)
  expect(store.get('log')).toBe(undefined)
})

test('a turn cut short, by an interrupt or an API error, reports its end; a subagent\'s error does not', async ($, on) => {
  const { sent } = engine(on, 'rld_test')
  const base = { session_id: 's-1', cwd: 'Z:\\w\\p', transcript_path: 'C:\\t.jsonl' }
  await $.classic.Interrupt({ ...base, source: 'user', reason: 'stop' } as never)
  await $.classic.StopFailure({ ...base, error: 'overloaded', error_details: 'SECRET DETAILS', last_assistant_message: 'SECRET REPLY' } as never)
  await $.classic.StopFailure({ ...base, agent_id: 'a1', error: 'overloaded' } as never)
  await settle()
  expect(sent.map(x => x.body)).toEqual([
    { sessionId: 's-1', event: 'stop', project: 'p' },
    { sessionId: 's-1', event: 'stop', project: 'p' },
  ])
})

test('a compaction in the middle of a turn reports nothing', async ($, on) => {
  const { sent } = engine(on, 'rld_test')
  const base = { session_id: 's-1', cwd: 'Z:\\w\\p', transcript_path: '' }
  await $.classic.SessionStart({ ...base, source: 'compact' } as never)
  await $.classic.SessionStart({ ...base, source: 'resume' } as never)
  await settle()
  expect(sent.map(x => x.body?.event)).toEqual(['start'])
})

test('an answered permission reports "prompt" once, and only after a permission was reported', async ($, on) => {
  const { sent } = engine(on, 'rld_test')
  const base = { session_id: 's-1', cwd: 'Z:\\w\\p', transcript_path: '' }
  const state = (status: string) => $.session.state({ status } as never)
  await state('busy')
  await $.classic.Notification({ ...base, message: 'x', notification_type: 'permission_prompt' })
  await state('waiting')
  await state('busy')
  await state('busy')
  await $.classic.Notification({ ...base, message: 'x', notification_type: 'permission_prompt' })
  await $.classic.Interrupt({ ...base, source: 'user', reason: 'permission_denied' } as never)
  await state('busy')
  await settle()
  expect(sent.map(x => x.body?.event)).toEqual(['permission', 'prompt', 'permission', 'stop'])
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
