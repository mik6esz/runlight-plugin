import type { EngineInterface, Register } from 'claude-code'

const SERVER = 'https://runlight.vercel.app'
/** This plugin's version (.claude-plugin/plugin.json): sent at pairing and at each session's start, so the app can tell an old one. */
const VERSION = '0.7.1'
const TOKEN_KEY = 'deviceToken'
// A server waking up after a quiet spell may miss the first deadline: one more try, given longer.
const REPORT_TIMEOUT_MS = 5000
const RETRY_TIMEOUT_MS = 10_000
const RETRY_AFTER_MS = 2000
// /runlight-log: off until turned on; the last reports, each its event, its session id's start and the result.
const LOG_ON_KEY = 'logOn'
const LOG_KEY = 'log'
const LOG_LINES = 50
const PAIR_TIMEOUT_MS = 10_000
// The app greys out a session with no sign of life for 25 minutes (docs/app.md): two missed beats and a margin.
const ALIVE_EVERY_MS = 10 * 60 * 1000
const TASK_STATUSES = new Set(['pending', 'in_progress', 'completed', 'deleted'])
const PAIR_CODE_LENGTH = 6
const NAME_MAX = 100
const NOT_PAIRED = 'Not paired: in the Runlight app tap Pair, then type /runlight-pair CODE.'

type TaskChange = { id: string; subject?: string; activeForm?: string; status?: string }
// Exactly the fields the server accepts (server/lib/session.ts): never prompts, code, tool input or output.
type Report = {
  sessionId: string
  event: 'start' | 'prompt' | 'task' | 'permission' | 'question' | 'stop' | 'background' | 'end' | 'alive'
  asks?: true
  title?: string
  project?: string
  task?: TaskChange
  /** Only on a session's start. */
  version?: string
  /** Only on a resumed session's start: seconds since its last reply ended. */
  rested?: number
}

const cut = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined

const QUESTION_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode'])
/** The desktop app's end-of-turn card: with `ask`, a question and its buttons wait on the user once the turn ends. */
const WRAP_UP_TOOL = 'mcp__ccd_turn__wrap_up'

// This session's turn ends on a wrap-up card that asks (one module per session; a reload forgets it, as it should).
let turnEndsAsking = false
// A permission prompt was reported and nothing since: the engine turning busy again means it was answered.
let awaitingPermission = false

/** A resumed session was done when Claude was closed: with this the server shows it ready since then, not idle. */
const restedFor = (e: { source?: string; seconds_since_last_response?: number }): { rested?: number } =>
  e.source === 'resume' && typeof e.seconds_since_last_response === 'number' && e.seconds_since_last_response >= 0
    ? { rested: Math.round(e.seconds_since_last_response) }
    : {}

/** The reply's last non-empty line, markdown marks aside, ends with a question mark. */
function endsOnQuestion(reply: unknown): boolean {
  if (typeof reply !== 'string') return false
  const last = reply.split('\n').map(l => l.replace(/[*_`>\s]+$/g, '').trim()).filter(Boolean).pop()
  return !!last && last.endsWith('?')
}

// Claude appends its title records every few turns; this much of the transcript's end holds the latest.
const TITLE_TAIL_BYTES = 256 * 1024
const TITLE_RECORD = /"type":"(custom-title|ai-title)","(?:customTitle|aiTitle)":"((?:[^"\\]|\\.)*)"/g

/**
 * The session's title when the hook brings none: an automatic title (as Claude's own list shows it) reaches hooks only
 * through the transcript. Only the title records are read from it; the user's own title wins over Claude's.
 */
async function transcriptTitle($: EngineInterface, path: unknown): Promise<string | undefined> {
  if (typeof path !== 'string' || !path) return
  try {
    const { size } = await $.fs.stat(path)
    const length = Math.min(size, TITLE_TAIL_BYTES)
    const tail = await $.fs.read(path, { offset: size - length, length })
    if (typeof tail !== 'string') return
    const latest: Record<string, string> = {}
    for (const [, kind, title] of tail.matchAll(TITLE_RECORD)) if (kind && title !== undefined) latest[kind] = title
    const raw = latest['custom-title'] ?? latest['ai-title']
    return raw === undefined ? undefined : cut(JSON.parse(`"${raw}"`), 200)
  } catch {
    return undefined
  }
}

const titleOf = async ($: EngineInterface, e: { session_title?: string; transcript_path?: string }) =>
  cut(e.session_title, 200) ?? (await transcriptTitle($, e.transcript_path))

const folderName = (cwd: string) => cut(cwd.split(/[\\/]/).filter(Boolean).pop(), 100)

const fields = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}

// Read on every report, never kept: pairing in one session (again, or with another phone) re-points all of them.
async function deviceToken($: EngineInterface): Promise<string | undefined> {
  const stored = await $.store.get(TOKEN_KEY)
  return typeof stored === 'string' ? stored : undefined
}

// Events go out one after another, in the order they happened, without holding the session up: a hook queues its event and goes on.
let outbox: Promise<void> = Promise.resolve()

function send($: EngineInterface, body: Report): Promise<void> {
  outbox = outbox.then(() => report($, body))
  // A headless run (claude -p) waits for the queue before it exits; an interactive one is never held.
  $.session.waitUntil(outbox, { label: 'runlight report' })
  return Promise.resolve()
}

async function report($: EngineInterface, body: Report): Promise<void> {
  try {
    const current = await deviceToken($)
    if (!current) return await note($, body, 'not paired, not sent')
    let lost = 'no answer'
    for (const [attempt, timeoutMs] of [REPORT_TIMEOUT_MS, RETRY_TIMEOUT_MS].entries()) {
      if (attempt > 0) await $.clock.sleep(RETRY_AFTER_MS)
      const response = await $.http
        .fetch(`${SERVER}/api/events`, {
          method: 'POST',
          headers: { authorization: `Bearer ${current}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
          timeoutMs,
        })
        .catch(() => undefined)
      if (!response || response.status >= 500) {
        lost = response ? String(response.status) : 'no answer'
        continue
      }
      if (response.status === 401 && (await deviceToken($)) === current) {
        await forget($, current)
        $.ui.toast('Runlight: this computer is no longer paired; pair it again with /runlight-pair.')
      }
      return await note($, body, `${response.status}${attempt > 0 ? ' after a retry' : ''}`)
    }
    await note($, body, `lost (${lost}, twice)`)
  } catch {
    // The phone misses one update; the session goes on.
  }
}

async function note($: EngineInterface, body: Report, result: string): Promise<void> {
  if ((await $.store.get(LOG_ON_KEY)) !== true) return
  const kept = await $.store.get(LOG_KEY)
  const lines = Array.isArray(kept) ? kept.filter((line): line is string => typeof line === 'string') : []
  const line = `${new Date().toISOString()} ${body.event} ${body.sessionId.slice(0, 8)}: ${result}`
  await $.store.set(LOG_KEY, [...lines, line].slice(-LOG_LINES))
}

async function log($: EngineInterface, args: string): Promise<string> {
  const word = args.trim().toLowerCase()
  if (word === 'on' || word === 'off') {
    await $.store.set(LOG_ON_KEY, word === 'on')
    if (word === 'off') await $.store.delete(LOG_KEY)
    return word === 'on' ? 'Runlight log on: /runlight-log shows the last reports.' : 'Runlight log off and cleared.'
  }
  if ((await $.store.get(LOG_ON_KEY)) !== true) {
    return 'Runlight log is off. /runlight-log on keeps the last 50 reports (event, session id start, result; never session content).'
  }
  const kept = await $.store.get(LOG_KEY)
  const lines = Array.isArray(kept) ? kept.filter((line): line is string => typeof line === 'string') : []
  return lines.length ? ['Last reports, newest last (204: delivered):', ...lines].join('\n') : 'Runlight log on; nothing reported since.'
}

function taskChange(toolName: string, toolInput: unknown, toolResponse: unknown): TaskChange | undefined {
  const input = fields(toolInput)
  if (toolName === 'TaskCreate') {
    const id = fields(fields(toolResponse).task).id
    if (typeof id !== 'string') return
    return { id, subject: cut(input.subject, 200), activeForm: cut(input.activeForm, 200) }
  }
  if (toolName === 'TaskUpdate' && typeof input.taskId === 'string') {
    const status = typeof input.status === 'string' && TASK_STATUSES.has(input.status) ? input.status : undefined
    const change = { id: input.taskId, status, subject: cut(input.subject, 200), activeForm: cut(input.activeForm, 200) }
    return status || change.subject || change.activeForm ? change : undefined
  }
}

/** "/runlight-pair K7Q-F2M Laptop": the code's six letters and digits (dashes and spaces allowed), then a name. */
function pairArgs(args: string): { code: string; name?: string } {
  const text = args.trim()
  let end = 0
  for (let found = 0; end < text.length && found < PAIR_CODE_LENGTH; end++) if (/[0-9a-z]/i.test(text[end] ?? '')) found++
  return { code: text.slice(0, end), name: cut(text.slice(end), NAME_MAX) }
}

/** The name the phones list this computer by: the one typed after the code, else the system's. */
async function computerName($: EngineInterface, typed: string | undefined): Promise<string | undefined> {
  return typed ?? cut(await $.env.get('COMPUTERNAME'), NAME_MAX) ?? cut(await $.env.get('HOSTNAME'), NAME_MAX)
}

/** A computer already paired sends its token and keeps it: the new phone joins the ones it reports to. */
async function pair($: EngineInterface, args: string): Promise<string> {
  const { code, name } = pairArgs(args)
  const current = await deviceToken($)
  if (!code) return current ? 'This computer is paired with Runlight; /runlight-phones lists its phones.' : NOT_PAIRED
  try {
    const response = await $.http.fetch(`${SERVER}/api/pair/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(current ? { authorization: `Bearer ${current}` } : {}) },
      body: JSON.stringify({ code, name: await computerName($, name), source: 'claude', version: VERSION }),
      timeoutMs: PAIR_TIMEOUT_MS,
    })
    if (response.status === 404) return 'That code is wrong or has expired; ask the app for a new one.'
    if (!response.ok) return `Pairing failed (${response.status}); try again in a moment.`
    const paired = cut(fields(JSON.parse(response.text)).deviceToken, 200)
    if (!paired) return 'Pairing failed: the server sent no token.'
    await $.store.set(TOKEN_KEY, paired)
    return paired === current
      ? 'Paired: this computer now reports to that phone as well; /runlight-phones lists them all.'
      : 'Paired: this computer now reports its sessions to Runlight.'
  } catch {
    return 'Pairing failed: the Runlight server could not be reached.'
  }
}

type Phone = { id: string; name?: string; pairedAt: number }

const when = (ms: number) => {
  const d = new Date(ms)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
}

const phoneName = (phone: Phone) => phone.name ?? 'an unnamed phone'

/** Forgets the token when the server no longer knows it, unless another session paired anew meanwhile. */
async function forget($: EngineInterface, token: string): Promise<void> {
  if ((await deviceToken($)) === token) await $.store.delete(TOKEN_KEY)
}

/** "/runlight-phones" lists the phones this computer reports to; "/runlight-phones remove 2" unpairs the second. */
async function phones($: EngineInterface, args: string): Promise<string> {
  const current = await deviceToken($)
  if (!current) return NOT_PAIRED
  const [verb, which] = args.trim().split(/\s+/)
  if (verb && verb !== 'remove') return 'Use /runlight-phones to list the phones, /runlight-phones remove NUMBER to unpair one.'
  const call = (method: string, path: string) =>
    $.http.fetch(`${SERVER}${path}`, { method, headers: { authorization: `Bearer ${current}` }, timeoutMs: PAIR_TIMEOUT_MS })
  try {
    const listed = await call('GET', '/api/phones')
    if (listed.status === 401) {
      await forget($, current)
      return `This computer is no longer paired. ${NOT_PAIRED}`
    }
    if (!listed.ok) return `Could not list the phones (${listed.status}); try again in a moment.`
    const list = fields(JSON.parse(listed.text)).phones as Phone[]
    if (!verb) {
      const lines = list.map((phone, i) => `${i + 1}. ${phoneName(phone)}, paired ${when(phone.pairedAt)}`)
      return ['Phones this computer reports to:', ...lines, 'Unpair one with /runlight-phones remove NUMBER.'].join('\n')
    }
    const phone = list[Number(which) - 1]
    if (!phone) return which ? `There is no phone ${which}; /runlight-phones lists them.` : 'Say which: /runlight-phones remove NUMBER.'
    const removed = await call('DELETE', `/api/phones?id=${encodeURIComponent(phone.id)}`)
    if (!removed.ok) return `Unpairing failed (${removed.status}); try again in a moment.`
    if (list.length > 1) return `Unpaired ${phoneName(phone)}.`
    await forget($, current)
    return `Unpaired ${phoneName(phone)}. It was the last phone, so this computer is no longer paired.`
  } catch {
    return 'The Runlight server could not be reached.'
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'runlight-pair', description: 'Pair this computer with a phone in the Runlight app' })
    await $.command.register({ name: 'runlight-phones', description: 'List the phones this computer reports to, or unpair one' })
    await $.command.register({ name: 'runlight-log', description: 'Show the last reports to the Runlight server; "on" or "off" to keep them' })
    // A heartbeat while the session is open: a computer asleep or off stops it, and the phone says "no data".
    $.clock.every(ALIVE_EVERY_MS, () => {
      $.session.id().then(sessionId => send($, { sessionId, event: 'alive' }), () => {})
    })
    return next(e)
  })

  on('command.run', { command: 'runlight-pair' }, async ($, e) => ({ text: await pair($, e.args) }))
  on('command.run', { command: 'runlight-phones' }, async ($, e) => ({ text: await phones($, e.args) }))
  on('command.run', { command: 'runlight-log' }, async ($, e) => ({ text: await log($, e.args) }))

  on('classic.SessionStart', async ($, e, next) => {
    // A compaction, often in the middle of a turn, restarts nothing the user sees: a start would show the session idle.
    if (e.source === 'compact') return next(e)
    await send($, { sessionId: e.session_id, event: 'start', title: await titleOf($, e), project: folderName(e.cwd), version: VERSION, ...restedFor(e) })
    return next(e)
  })

  on('classic.UserPromptSubmit', async ($, e, next) => {
    turnEndsAsking = false
    awaitingPermission = false
    await send($, { sessionId: e.session_id, event: 'prompt', title: await titleOf($, e), project: folderName(e.cwd) })
    return next(e)
  })

  // A question for the user (options to pick) or a plan to approve: the session waits for an answer.
  // PreToolUse's e is the tool call's envelope (tool, tool_use_id, arguments): no session fields, so ask the session.
  on('classic.PreToolUse', async ($, e, next) => {
    if (QUESTION_TOOLS.has(e.tool)) await send($, { sessionId: await $.session.id(), event: 'question' })
    // Only whether the card asks is kept, never the question or the recap.
    const ask = (e as { ask?: unknown }).ask
    if (e.tool === WRAP_UP_TOOL && typeof ask === 'string' && ask.trim()) turnEndsAsking = true
    return next(e)
  })

  on('classic.PostToolUse', async ($, e, next) => {
    // Answered: back to work (the server's "prompt" means working).
    if (QUESTION_TOOLS.has(e.tool_name)) await send($, { sessionId: e.session_id, event: 'prompt', project: folderName(e.cwd) })
    const task = taskChange(e.tool_name, e.tool_input, e.tool_response)
    if (task) await send($, { sessionId: e.session_id, event: 'task', project: folderName(e.cwd), task })
    return next(e)
  })

  on('classic.Notification', async ($, e, next) => {
    if (e.notification_type === 'permission_prompt') {
      awaitingPermission = true
      await send($, { sessionId: e.session_id, event: 'permission', project: folderName(e.cwd) })
    }
    return next(e)
  })

  // The permission was answered and the turn goes on (no classic hook tells that): back to work.
  on('session.state', async ($, e, next) => {
    if (awaitingPermission && e.status === 'busy') {
      awaitingPermission = false
      await send($, { sessionId: await $.session.id(), event: 'prompt' })
    }
    return next(e)
  })

  on('classic.Stop', async ($, e, next) => {
    awaitingPermission = false
    if (turnEndsAsking) {
      // A card with a question and buttons: a question, as sure as AskUserQuestion's.
      turnEndsAsking = false
      await send($, { sessionId: e.session_id, event: 'question', project: folderName(e.cwd) })
      return next(e)
    }
    // The turn ended while work it started still runs in the background: the session is not waiting for the user yet.
    // Only that some runs goes out, never what (the tasks' descriptions and commands stay here).
    if ((e.background_tasks?.length ?? 0) > 0) {
      await send($, { sessionId: e.session_id, event: 'background', project: folderName(e.cwd) })
      return next(e)
    }
    // Only whether the reply ends on a question goes out, never the reply: the app treats it as a question if asked to.
    const asks = endsOnQuestion(e.last_assistant_message) ? { asks: true as const } : {}
    await send($, { sessionId: e.session_id, event: 'stop', project: folderName(e.cwd), ...asks })
    return next(e)
  })

  // A turn cut short has no Stop: interrupted (Esc, a refused permission) or ended by an API error. The session waits for
  // the user; without this it would show as working for as long as it stays open.
  on('classic.Interrupt', async ($, e, next) => {
    turnEndsAsking = false
    awaitingPermission = false
    await send($, { sessionId: e.session_id, event: 'stop', project: folderName(e.cwd) })
    return next(e)
  })

  on('classic.StopFailure', async ($, e, next) => {
    if (e.agent_id) return next(e) // a subagent's: the turn itself goes on
    turnEndsAsking = false
    awaitingPermission = false
    await send($, { sessionId: e.session_id, event: 'stop', project: folderName(e.cwd) })
    return next(e)
  })

  on('classic.SessionEnd', async ($, e, next) => {
    await send($, { sessionId: e.session_id, event: 'end' })
    // The session is closing: let the queue out first.
    await outbox
    return next(e)
  })
}
