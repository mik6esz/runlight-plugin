import type { EngineInterface, Register } from 'claude-code'

/** This plugin's version (.claude-plugin/plugin.json): sent at pairing and at each session's start, so the app can tell an old one. */
const VERSION = '0.8.2'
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
// Each open session looks this often whether the computer owes the server a sign of life (beat).
const TICK_MS = 5 * 60 * 1000
// How long the computer may stay silent: what the server's answers ask for (their runlight-alive header), kept for all
// sessions; until one has asked, each session beats for itself, this often.
const PACE_KEY = 'aliveMs'
const DEFAULT_ALIVE_MS = 10 * 60 * 1000
const BEAT_MARGIN_MS = 30 * 1000 // a tick a little early still counts, or the beat would wait for the next one
// The last heartbeat sent for this computer's sessions, and each open session's own record.
const BEAT_KEY = 'beat'
const OPEN_PREFIX = 'open:'
const MAX_SESSIONS = 100 // the server takes no more at once
// Work going on after an answered permission is told only once it lasts: the next prompt often comes at once.
const RESUME_HOLD_MS = 3000
// A state the server already has is not sent again for this long (then it is, in case the server lost it).
const REPEAT_MS = 10 * 60 * 1000
const STATES = new Set(['prompt', 'permission', 'question', 'background', 'stop'])
const TASK_STATUSES = new Set(['pending', 'in_progress', 'completed', 'deleted'])
const PAIR_CODE_LENGTH = 6
const NAME_MAX = 100
const NOT_PAIRED = 'Not paired: in the Runlight app tap Pair, then type /runlight-pair CODE.'

type TaskChange = { id: string; subject?: string; activeForm?: string; status?: string }
// Exactly the fields the server accepts (server/lib/session.ts): never prompts, code, tool input or output.
type Report = {
  sessionId: string
  event: 'start' | 'prompt' | 'task' | 'permission' | 'question' | 'stop' | 'background' | 'end'
  asks?: true
  title?: string
  project?: string
  task?: TaskChange
  /** Only on a session's start. */
  version?: string
  /** Only on a resumed session's start: seconds since its last reply ended. */
  rested?: number
}

/** A heartbeat: for every open session of this computer, or for one, as an older server takes it. */
type Alive = { event: 'alive'; sessions: string[] } | { event: 'alive'; sessionId: string }

/** An open session: when it last looked in, and when the server last heard from it (but for another session's heartbeat). */
type Open = { tick: number; heard: number }
/** A shared heartbeat: when, and for which sessions. */
type Beat = { at: number; sessions: string[] }

const cut = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined

const QUESTION_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode'])

// This session's turn ends on a wrap-up card that asks (one module per session; a reload forgets it, as it should).
let turnEndsAsking = false
// A permission prompt was reported and nothing since: the engine turning busy again means it was answered.
let awaitingPermission = false
// Counts the reports asked for: work resumed after a permission is told only if none came meanwhile.
let asked = 0
// The last report the server took, by the token it took it from, and when it last heard from this session.
let told: { token: string; sessionId: string; at: number; event: string; title?: string; asks: boolean } | undefined
let heardAt = 0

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
  asked++
  outbox = outbox.then(() => report($, body))
  // A headless run (claude -p) waits for the queue before it exits; an interactive one is never held.
  $.session.waitUntil(outbox, { label: 'runlight report' })
  return Promise.resolve()
}

/** The server has this state of the session, with this title, already: another report would only cost a request. */
const nothingNew = (body: Report, token: string, now: number): boolean =>
  told !== undefined &&
  STATES.has(body.event) &&
  told.token === token &&
  told.sessionId === body.sessionId &&
  told.event === body.event &&
  told.asks === (body.asks === true) &&
  (body.title === undefined || body.title === told.title) &&
  now - told.at < REPEAT_MS

async function report($: EngineInterface, body: Report): Promise<void> {
  try {
    const current = await deviceToken($)
    if (!current) return await note($, body, 'not paired, not sent')
    if (nothingNew(body, current, await $.clock.now())) return await note($, body, 'nothing new, not sent')
    if (await deliver($, current, body)) {
      heardAt = await $.clock.now()
      const { sessionId } = body
      // A task counts as work (the server's status after it).
      const event = body.event === 'task' ? 'prompt' : body.event
      const title = body.title ?? (told?.sessionId === sessionId ? told.title : undefined)
      told = { token: current, sessionId, at: heardAt, event, title, asks: body.asks === true }
    } else told = undefined // whatever it was, the next report goes out
  } catch {
    // The phone misses one update; the session goes on.
  }
}

// Every address is written out where it is called: Claude's plugin directory checks there where a mod sends to.
/** Sends one report, trying once more when the server does not answer; whether the server took it. */
async function deliver($: EngineInterface, current: string, body: Report | Alive): Promise<boolean> {
  let lost = 'no answer'
  for (const [attempt, timeoutMs] of [REPORT_TIMEOUT_MS, RETRY_TIMEOUT_MS].entries()) {
    if (attempt > 0) await $.clock.sleep(RETRY_AFTER_MS)
    const response = await $.http
      .fetch('https://runlight.michalszustak.pl/api/events', {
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
    // 400: an older server, which does not know a shared heartbeat. Any other refusal says nothing about the pace.
    if (response.ok || response.status === 400) await keepPace($, Number(response.headers['runlight-alive']) * 1000)
    await note($, body, `${response.status}${attempt > 0 ? ' after a retry' : ''}`)
    return response.ok
  }
  await note($, body, `lost (${lost}, twice)`)
  return false
}

/** Keeps what the server asked for, for every session; a server that asks for nothing takes no shared heartbeat. */
async function keepPace($: EngineInterface, aliveMs: number): Promise<void> {
  const kept = await $.store.get(PACE_KEY)
  if (aliveMs > 0 ? kept !== aliveMs : kept !== undefined) await (aliveMs > 0 ? $.store.set(PACE_KEY, aliveMs) : $.store.delete(PACE_KEY))
}

const isOpen = (value: unknown): value is Open => typeof fields(value).tick === 'number' && typeof fields(value).heard === 'number'
const isBeat = (value: unknown): value is Beat => typeof fields(value).at === 'number' && Array.isArray(fields(value).sessions)

/** Records this session as open, for the computer's other sessions to see. */
const lookIn = ($: EngineInterface, sessionId: string, now: number) =>
  $.store.set(OPEN_PREFIX + sessionId, { tick: now, heard: heardAt } satisfies Open)

/**
 * The computer's other open sessions. Each looks in every TICK_MS, so one that has not since a tick before this session's
 * own last look has ended without saying so, and its record goes. By that look, not by the clock: after the computer
 * slept every record is as old.
 */
async function otherSessions($: EngineInterface, own: string, lastLook: number): Promise<Map<string, Open>> {
  const others = new Map<string, Open>()
  for (const key of await $.store.keys()) {
    const id = key.slice(OPEN_PREFIX.length)
    if (!key.startsWith(OPEN_PREFIX) || id === own) continue
    const open = await $.store.get(key)
    if (isOpen(open) && open.tick >= lastLook - TICK_MS) others.set(id, open)
    else await $.store.delete(key)
  }
  return others
}

/**
 * The heartbeat: one request for all of this computer's open sessions, from whichever finds first that the server has not
 * heard of one of them for as long as it asked. A computer asleep or off sends none, and the phone says "no data".
 */
async function beat($: EngineInterface): Promise<void> {
  const current = await deviceToken($)
  if (!current) return
  const sessionId = await $.session.id()
  const now = await $.clock.now()
  const before = await $.store.get(OPEN_PREFIX + sessionId)
  await lookIn($, sessionId, now)
  const asks = await $.store.get(PACE_KEY)
  if (typeof asks !== 'number') {
    // No server has asked for shared ones: this session's own.
    if (now - heardAt >= DEFAULT_ALIVE_MS - BEAT_MARGIN_MS && (await deliver($, current, { event: 'alive', sessionId }))) heardAt = now
    return
  }
  const open = await otherSessions($, sessionId, isOpen(before) ? before.tick : now - TICK_MS)
  open.set(sessionId, { tick: now, heard: heardAt })
  const { value, version } = await $.store.get(BEAT_KEY, { isVersioned: true })
  const last: Beat = isBeat(value) ? value : { at: 0, sessions: [] }
  const quietest = Math.min(...[...open].map(([id, { heard }]) => Math.max(heard, last.sessions.includes(id) ? last.at : 0)))
  if (now - quietest < asks - BEAT_MARGIN_MS) return
  // Whoever writes first sends it; one that finds the record changed leaves it to them.
  const sessions = [...open.keys()].slice(-MAX_SESSIONS)
  const { isSet } = await $.store.set(BEAT_KEY, { at: now, sessions } satisfies Beat, { ifVersion: version })
  if (!isSet) return
  if (await deliver($, current, { event: 'alive', sessions })) heardAt = now
  else await $.store.set(BEAT_KEY, last) // the next look tries again
}

async function note($: EngineInterface, body: Report | Alive, result: string): Promise<void> {
  if ((await $.store.get(LOG_ON_KEY)) !== true) return
  const kept = await $.store.get(LOG_KEY)
  const lines = Array.isArray(kept) ? kept.filter((line): line is string => typeof line === 'string') : []
  const whose = 'sessions' in body ? `${body.sessions.length} open` : body.sessionId.slice(0, 8)
  const line = `${new Date().toISOString()} ${body.event} ${whose}: ${result}`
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
    const response = await $.http.fetch('https://runlight.michalszustak.pl/api/pair/claim', {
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
  try {
    const listed = await $.http.fetch('https://runlight.michalszustak.pl/api/phones', {
      method: 'GET',
      headers: { authorization: `Bearer ${current}` },
      timeoutMs: PAIR_TIMEOUT_MS,
    })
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
    const removed = await $.http.fetch('https://runlight.michalszustak.pl/api/phones', {
      method: 'DELETE',
      headers: { authorization: `Bearer ${current}`, 'content-type': 'application/json' },
      body: JSON.stringify({ id: phone.id }),
      timeoutMs: PAIR_TIMEOUT_MS,
    })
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
    $.clock.every(TICK_MS, () => {
      beat($).catch(() => {}) // the store busy: the next look, or another session's, sends it
    })
    return next(e)
  })

  on('command.run', { command: 'runlight-pair' }, async ($, e) => ({ text: await pair($, e.args) }))
  on('command.run', { command: 'runlight-phones' }, async ($, e) => ({ text: await phones($, e.args) }))
  on('command.run', { command: 'runlight-log' }, async ($, e) => ({ text: await log($, e.args) }))

  on('classic.SessionStart', async ($, e, next) => {
    // A compaction, often in the middle of a turn, restarts nothing the user sees: a start would show the session idle.
    if (e.source === 'compact') return next(e)
    // Also after /clear, which goes on with a new session. The start below is on its way: heard from, as of now.
    heardAt = await $.clock.now()
    await lookIn($, e.session_id, heardAt).catch(() => {})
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
  on('classic.PreToolUse', { tool: ['AskUserQuestion', 'ExitPlanMode'] }, async ($, e, next) => {
    await send($, { sessionId: await $.session.id(), event: 'question' })
    return next(e)
  })

  // The desktop app's end-of-turn card: with `ask`, a question and its buttons wait on the user once the turn ends.
  // Only whether the card asks is kept, never the question or the recap.
  on('classic.PreToolUse', { tool: 'mcp__ccd_turn__wrap_up' }, async ($, e, next) => {
    if (cut(fields(e).ask, 1)) turnEndsAsking = true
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

  // The permission was answered and the turn goes on (no classic hook tells that): back to work, unless something else,
  // often the next permission, comes within RESUME_HOLD_MS.
  on('session.state', async ($, e, next) => {
    if (awaitingPermission && e.status === 'busy') {
      awaitingPermission = false
      const sessionId = await $.session.id()
      const before = asked
      $.clock.after(RESUME_HOLD_MS, () => {
        if (asked === before) void send($, { sessionId, event: 'prompt' })
      })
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
    await Promise.all([outbox, $.store.delete(OPEN_PREFIX + e.session_id).catch(() => {})])
    return next(e)
  })
}
