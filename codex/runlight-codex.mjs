#!/usr/bin/env node
// Runlight for Codex: Codex's command hooks call this script, which sends each session's state to the Runlight server,
// the same events the Claude Code plugin sends (docs/codex.md). Nothing else leaves the computer: never a prompt, a
// reply, a command or a file; only the session id, its name in Codex, its folder's name, its state, its plan steps'
// titles and states, and whether a reply ended with a question mark.
//
//   node runlight-codex.mjs pair CODE [NAME]   pair this computer's Codex with the Runlight app (the code from Pair)
//   node runlight-codex.mjs install [CODE]     add the hooks to Codex's hooks.json (then in Codex: "Trust all and continue", or /hooks, t), and pair with CODE
//   node runlight-codex.mjs plan               turn on Codex's plan tool in its config.toml, so its steps can be shown
//   node runlight-codex.mjs uninstall          take the hooks out again
//   node runlight-codex.mjs status             paired or not, hooks installed or not, the version
//   node runlight-codex.mjs update             replace this script with the newest one from the Runlight repository
//   node runlight-codex.mjs hook               what the hooks run (reads Codex's hook event on stdin)
//   node runlight-codex.mjs watch              what the background hook runs while a turn lasts
import { execFileSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER = process.env.RUNLIGHT_SERVER || "https://runlight.michalszustak.pl"; // the override is for tests
const TIMEOUT_MS = 3000; // with the wait in markTurn still within a hook's 5 s
/** This script's version: sent at pairing and at each session's start, so the app can tell an old one. */
const VERSION = "1.0.8";
const NEWEST_URL = process.env.RUNLIGHT_UPDATE_URL || "https://raw.githubusercontent.com/mik6esz/runlight-plugin/main/codex/runlight-codex.mjs"; // the override is for tests
const HOME = process.env.CODEX_HOME || join(homedir(), ".codex");
const TOKEN_FILE = join(HOME, "runlight.json");
const HOOKS_FILE = join(HOME, "hooks.json");
const CONFIG_FILE = join(HOME, "config.toml");
/** Codex's thread names: one JSON line per naming ({ id, thread_name, updated_at }), the newest line winning. */
const INDEX_FILE = join(HOME, "session_index.jsonl");
const INDEX_TAIL_BYTES = 256 * 1024;
const TURN_TAIL_BYTES = 64 * 1024 * 1024;
const SCRIPT = resolve(fileURLToPath(import.meta.url));
const MARK = "runlight-codex.mjs";
/** One small file for each running turn (its id and what its hooks saw, no content), shared by the hooks and the watcher. */
const TURNS = join(tmpdir(), "runlight-codex");

const readToken = () => {
  try { return JSON.parse(readFileSync(TOKEN_FILE, "utf8")).deviceToken; } catch { return undefined; }
};

async function post(path, body, token) {
  const headers = { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
  return fetch(SERVER + path, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
}

/** The JSON lines at a file's end that hold `text`, the newest first; from an append-only file, so at most `most` bytes are read. */
function* newestLines(file, text, most) {
  let fd;
  try {
    fd = openSync(file, "r");
    let at = fstatSync(fd).size, left = most, rest = Buffer.alloc(0);
    while (at > 0 && left > 0) {
      const part = Buffer.alloc(Math.min(at, left, 256 * 1024));
      at -= part.length;
      left -= part.length;
      readSync(fd, part, 0, part.length, at);
      rest = Buffer.concat([part, rest]);
      const whole = at > 0 ? rest.indexOf(10) + 1 : 0; // what stands before the first line's end goes with the part before it
      if (at > 0 && !whole) continue;
      const lines = rest.subarray(whole).toString("utf8").split("\n");
      rest = rest.subarray(0, whole);
      for (const line of lines.reverse()) {
        if (!line.includes(text)) continue;
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        if (entry) yield entry;
      }
    }
  } catch { /* no such file: the caller goes without */ } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The session's name in Codex, from its session index; none yet: the app shows the folder. */
function threadName(id) {
  for (const entry of newestLines(INDEX_FILE, id, INDEX_TAIL_BYTES)) {
    if (entry.id === id && typeof entry.thread_name === "string" && entry.thread_name.trim()) return cut(entry.thread_name, 200);
  }
  return undefined;
}

/**
 * Whether Codex's automatic reviewer answers this turn's permissions, so nobody is asked (its default from 0.180.0 on).
 * Codex calls PermissionRequest before it chooses who answers, and the hook does not say; the turn's settings in the
 * session file do. Without them the wait is reported, as it always was.
 */
function reviewedByCodex({ transcript_path: file, turn_id: turn }) {
  if (!file) return false;
  for (const { type, payload } of newestLines(file, '"turn_context"', TURN_TAIL_BYTES)) {
    if (type !== "turn_context" || !payload) continue;
    const { turn_id: of, approval_policy: policy, approvals_reviewer: reviewer } = payload;
    return of === turn && (reviewer === "auto_review" || reviewer === "guardian_subagent") && (policy === "on-request" || Boolean(policy?.granular));
  }
  return false;
}

// The server takes session ids of letters, digits and dashes, at most 64.
const sessionIdOf = (id) => String(id).replace(/[^A-Za-z0-9-]/g, "-").slice(0, 64);
const cut = (text, max) => String(text).trim().slice(0, max);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const sizeOf = (file) => { try { return statSync(file).size; } catch { return undefined; } };

/** What every event of a session carries: its id, its name in Codex, its folder's name. */
function baseOf(input) {
  const project = input.cwd ? cut(basename(input.cwd), 100) || undefined : undefined;
  const title = threadName(String(input.session_id));
  return { sessionId: sessionIdOf(input.session_id), ...(title ? { title } : {}), ...(project ? { project } : {}) };
}

/** Codex's hook event → the Runlight event it means, in a list (empty for the others). */
function eventsFor(input) {
  const sessionId = sessionIdOf(input.session_id ?? "");
  if (!sessionId) return [];
  // A subagent's hooks name the session it works for: only its wait for the user is the session's own.
  if (input.agent_id && input.hook_event_name !== "PermissionRequest") return [];
  if (input.hook_event_name === "SessionEnd") return [{ sessionId, event: "end" }];
  const base = baseOf(input);
  switch (input.hook_event_name) {
    case "SessionStart":
      // A compaction restarts nothing the user sees.
      return input.source === "compact" ? [] : [{ ...base, event: "start", version: VERSION }];
    case "UserPromptSubmit":
      return [{ ...base, event: "prompt" }];
    case "PermissionRequest":
      return [{ ...base, event: "permission" }];
    case "PostToolUse": {
      if (input.tool_name !== "update_plan") return [];
      const plan = Array.isArray(input.tool_input?.plan) ? input.tool_input.plan.slice(0, 50) : [];
      const statuses = new Set(["pending", "in_progress", "completed"]);
      // The whole plan in one event: it replaces the list, so a plan made shorter leaves no old steps.
      const tasks = plan
        .filter((item) => typeof item?.step === "string" && item.step.trim())
        .map((item, i) => ({ id: `p${i}`, subject: cut(item.step, 200), status: statuses.has(item.status) ? item.status : "pending" }));
      return [{ ...base, event: "plan", tasks }];
    }
    case "Stop": {
      const reply = typeof input.last_assistant_message === "string" ? input.last_assistant_message.replace(/[*_`>\s]+$/, "") : ""; // markdown marks aside
      return [{ ...base, event: "stop", ...(reply.endsWith("?") ? { asks: true } : {}) }];
    }
    case "Interrupt":
      return [{ ...base, event: "stop" }];
    default:
      return [];
  }
}

async function readInput() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  try { return JSON.parse(raw); } catch { return {}; } // nothing to report
}

async function hook() {
  const input = await readInput();
  // Stop wants JSON on stdout when it exits 0; the other hooks would add any text to the model's context.
  if (input.hook_event_name === "Stop") process.stdout.write("{}\n");
  const token = readToken();
  if (!token) return;
  if (input.hook_event_name === "PermissionRequest" && reviewedByCodex(input)) return;
  await noteTurn(input);
  for (const event of eventsFor(input)) await send(event, token);
}

async function send(event, token) {
  try { await post("/api/events", event, token); } catch { /* the next event mends it */ }
}

// A turn's file, under the session's id or the subagent's. Each hook that reports marks it anew (`mark`), so the watcher
// knows whether what it saw still holds.
const turnFile = (id) => join(TURNS, `${id}.json`);
const sendingFile = (id) => join(TURNS, `${id}.sending`);
const watchFile = (id, turn) => join(TURNS, `${id}.${sessionIdOf(turn)}.watch`);
const readTurn = (id) => {
  try { return JSON.parse(readFileSync(turnFile(id), "utf8")); } catch { return undefined; }
};
/** Marks what a hook saw, then lets a report of the watcher's already on its way go first. */
async function markTurn(id, changes) {
  try {
    mkdirSync(TURNS, { recursive: true });
    // Whole or not at all: hooks run side by side, and the watcher reads.
    const draft = `${turnFile(id)}.${process.pid}`;
    writeFileSync(draft, JSON.stringify({ ...readTurn(id), ...changes, mark: `${Date.now()} ${process.pid}` }));
    for (let tries = 1; ; tries++) {
      // Windows refuses while another process has the old one open, which it has for a moment.
      try { renameSync(draft, turnFile(id)); break; } catch (error) { if (tries === 40) { rmSync(draft, { force: true }); throw error; } }
      await sleep(25);
    }
    for (const by = Date.now() + 1500; existsSync(sendingFile(id)) && Date.now() < by; ) await sleep(50);
    rmSync(sendingFile(id), { force: true });
  } catch { /* no place for it: the hooks tell what they can */ }
}

const turnIdOf = (input) => sessionIdOf(input.agent_id ?? input.session_id ?? "");
/** Keeps the turn's file as the hook event wants it. */
async function noteTurn(input) {
  const id = turnIdOf(input);
  if (!id) return;
  const file = input.transcript_path;
  switch (input.hook_event_name) {
    case "UserPromptSubmit": {
      const turn = String(input.turn_id ?? "");
      const from = sizeOf(file);
      if (!turn || from === undefined) return; // no session file: the hooks tell what they can
      const running = readTurn(id);
      if (running?.turn === turn && !running.ended) return markTurn(id, {}); // one more prompt in the middle of the turn
      return markTurn(id, { turn, from, ended: false, asked: null });
    }
    case "PermissionRequest":
      return readTurn(id) && markTurn(id, { asked: sizeOf(file) ?? null });
    case "PostToolUse":
      return readTurn(id) && markTurn(id, {});
    case "Stop":
    case "Interrupt":
      return readTurn(id) && markTurn(id, { ended: true });
    case "SessionEnd": { // Codex stops the watcher with the session, so its files are cleared here
      const { turn } = readTurn(id) ?? {};
      if (!turn) return;
      await markTurn(id, { ended: true });
      for (const left of [turnFile(id), watchFile(id, turn)]) rmSync(left, { force: true });
    }
  }
}

// What Codex's hooks do not tell: that a turn ended by an error, that a permitted command is done, a question in the
// middle of a turn. Its session file shows all three, so a hook that Codex runs in the background (`async`, from 0.150
// on; older versions leave it out) reads what is added to that file until the turn ends. A process the hook left behind
// would not do: on Windows it inherits the hook's output, for whose end Codex waits. Codex does not promise the file's
// format: where it changes, only these are lost.
const LOOK_MS = 500;
const ANSWERED_AFTER_MS = 600; // a refusal that stops the turn calls Interrupt within that time
const ENDED_AFTER_MS = 2000; // the turn's own hook, if one comes, comes first and knows more
const WATCH_AT_MOST_S = 12 * 60 * 60;
const QUESTION_TOOL = "request_user_input";

/** Reads the lines added to a file since the last call: [{ at, entry }], `at` the byte each begins at. */
function follow(file, from) {
  let at = from, rest = Buffer.alloc(0);
  return () => {
    const size = sizeOf(file) ?? 0;
    if (size <= at + rest.length) return [];
    let fd;
    try {
      fd = openSync(file, "r");
      const added = Buffer.alloc(size - at - rest.length);
      const read = readSync(fd, added, 0, added.length, at + rest.length);
      rest = Buffer.concat([rest, added.subarray(0, read)]);
    } catch { return []; } finally { if (fd !== undefined) closeSync(fd); }
    const lines = [];
    for (let end; (end = rest.indexOf(10)) >= 0; rest = rest.subarray(end + 1)) {
      try { lines.push({ at, entry: JSON.parse(rest.subarray(0, end).toString("utf8")) }); } catch { /* not a line of ours */ }
      at += end + 1;
    }
    return lines;
  };
}

async function watch() {
  const input = await readInput();
  const token = readToken();
  const id = turnIdOf(input);
  const turn = String(input.turn_id ?? "");
  if (!token || !id || !turn) return;
  try {
    mkdirSync(TURNS, { recursive: true });
    closeSync(openSync(watchFile(id, turn), "wx"));
  } catch { return; } // a second prompt in the same turn, which has its watcher
  try { await watchTurn(input, id, turn, token); } finally { rmSync(watchFile(id, turn), { force: true }); }
}

async function watchTurn(input, id, turn, token) {
  const own = !input.agent_id;
  const started = Date.now();
  let added;
  const calls = new Map(); // the turn's tool calls: { name, opened, closed }, bytes of the file
  let asking = false, answered = null, answeredSince, endedSince, lost = 0;

  /** Reports what was seen unless a hook has told something newer since; whether it did. */
  const tell = async (event, seen) => {
    try { writeFileSync(sendingFile(id), ""); } catch { return false; }
    const holds = readTurn(id)?.mark === seen;
    if (holds) await send({ ...baseOf(input), event }, token);
    rmSync(sendingFile(id), { force: true });
    return holds;
  };
  // A subagent may outlive the turn that started it: then its session is not at work.
  const atWork = () => (own || readTurn(sessionIdOf(input.session_id))?.ended === false ? "prompt" : "stop");
  /** Whether what waited when the permission was asked has ended: the call itself and any made along with it. */
  const permissionOver = (asked) => {
    const since = [...calls.values()].filter((c) => c.closed === undefined || c.closed >= asked);
    const waited = since.filter((c) => c.opened < asked);
    return waited.length ? waited.every((c) => c.closed !== undefined) : since.some((c) => c.closed !== undefined);
  };

  while (Date.now() - started < (WATCH_AT_MOST_S - 60) * 1000) {
    await sleep(LOOK_MS);
    const now = Date.now();
    const mine = readTurn(id);
    if (mine?.turn !== turn) { if (++lost > 10) return; continue; } // not noted yet, or the next turn's by now
    lost = 0;
    added ??= follow(input.transcript_path, mine.from);
    for (const { at, entry } of added()) {
      const { type = "", call_id: call, name, turn_id: of } = entry?.payload ?? {};
      if (call && /_call$/.test(type)) calls.set(call, { name, opened: at });
      else if (call && /_output$/.test(type) && calls.has(call)) calls.get(call).closed = at;
      else if (of === turn && (type === "task_complete" || type === "turn_aborted")) endedSince = now;
    }
    if (mine.ended) break;
    const permission = Number.isInteger(mine.asked) && mine.asked !== answered;
    if (endedSince) {
      if (own && now - endedSince < ENDED_AFTER_MS) continue;
      // A subagent's end says nothing of the session's, but ends what the subagent waited for.
      if ((own || permission || asking) && !(await tell(own ? "stop" : atWork(), mine.mark))) continue;
      break;
    }
    const asks = [...calls.values()].some((c) => c.name === QUESTION_TOOL && c.closed === undefined);
    if (asks !== asking) {
      if (await tell(asks ? "question" : atWork(), mine.mark)) asking = asks;
    } else if (permission && permissionOver(mine.asked)) {
      answeredSince ??= now;
      if (now - answeredSince >= ANSWERED_AFTER_MS && (await tell(atWork(), mine.mark))) { answered = mine.asked; answeredSince = undefined; }
    }
  }
  if (readTurn(id)?.turn === turn) rmSync(turnFile(id), { force: true });
}

async function pair(code, name) {
  if (!code) return fail("Usage: node runlight-codex.mjs pair CODE [NAME] (the code from Pair in the Runlight app).");
  const current = readToken();
  let response;
  try {
    response = await post("/api/pair/claim", { code, name: cut(name || hostname(), 100), source: "codex", version: VERSION }, current);
  } catch { return fail("Pairing failed: the Runlight server could not be reached."); }
  if (response.status === 404) return fail("That code is wrong or has expired; ask the app for a new one.");
  if (!response.ok) return fail(`Pairing failed (${response.status}); try again in a moment.`);
  const { deviceToken } = await response.json();
  if (!deviceToken) return fail("Pairing failed: the server sent no token.");
  mkdirSync(HOME, { recursive: true });
  writeFileSync(TOKEN_FILE, JSON.stringify({ deviceToken }, null, 2) + "\n", { mode: 0o600 });
  console.log(deviceToken === current ? "Paired: Codex here now reports to that phone as well." : "Paired: Codex here now reports its sessions to Runlight.");
  if (!installed()) console.log("Next: node runlight-codex.mjs install, then restart Codex and choose \"Trust all and continue\" (or type /hooks and press t).");
}

// The hooks this script needs, each running it once per event, in order (events must not overtake each other).
// The status message is also the hook's name in Codex's /hooks list; SessionEnd and Interrupt allow at most 3 seconds.
// The background one only watches, and its reports keep to the hooks' order by the turn's file.
const HOOKS = [
  ["SessionStart", { matcher: "startup|resume|clear|fork", name: "session start" }],
  ["UserPromptSubmit", { name: "prompt" }],
  ["UserPromptSubmit", { name: "turn watch", run: "watch", timeout: WATCH_AT_MOST_S, async: true }],
  ["PermissionRequest", { name: "permission request" }],
  ["PostToolUse", { matcher: "^update_plan$", name: "plan update" }],
  ["Stop", { name: "turn end" }],
  ["Interrupt", { name: "interrupt", timeout: 3 }],
  ["SessionEnd", { name: "session end", timeout: 3 }],
];
const handler = ({ name, run = "hook", timeout = 5, async: inBackground }) =>
  ({ type: "command", command: `node "${SCRIPT}" ${run}`, timeout, ...(inBackground ? { async: true } : {}), statusMessage: `Runlight: ${name}` });

function readHooks() {
  if (!existsSync(HOOKS_FILE)) return { hooks: {} };
  let parsed;
  try { parsed = JSON.parse(readFileSync(HOOKS_FILE, "utf8")); } catch { return undefined; }
  return { ...parsed, hooks: parsed.hooks ?? {} };
}
const ours = (group) => (group.hooks ?? []).some((h) => typeof h.command === "string" && h.command.includes(MARK));
const installed = () => { try { return Object.values(readHooks().hooks).some((groups) => groups.some(ours)); } catch { return false; } };
const brokenHooks = () => fail(`${HOOKS_FILE} is not valid JSON: correct it and run this again. Nothing was changed.`);

function writeHooks(config) {
  mkdirSync(dirname(HOOKS_FILE), { recursive: true });
  if (existsSync(HOOKS_FILE)) renameSync(HOOKS_FILE, HOOKS_FILE + ".bak");
  writeFileSync(HOOKS_FILE, JSON.stringify(config, null, 2) + "\n");
}

/** With a code it pairs as well, first, so what it says at the end is what is left to do. A code refused still installs. */
async function install(code, name) {
  const config = readHooks();
  if (!config) return brokenHooks();
  for (const event of Object.keys(config.hooks)) config.hooks[event] = config.hooks[event].filter((g) => !ours(g));
  for (const [event, spec] of HOOKS) (config.hooks[event] ??= []).push({ ...(spec.matcher ? { matcher: spec.matcher } : {}), hooks: [handler(spec)] });
  writeHooks(config);
  console.log(`Hooks added to ${HOOKS_FILE} (the old file kept as hooks.json.bak).`);
  if (code) await pair(code, name);
  console.log("Restart Codex. When it shows \"Hooks need review\", choose \"Trust all and continue\"; if it doesn't, type /hooks and press t on its first screen (in the Codex app: Settings > Hooks). Then start a session." + (readToken() ? "" : " Pair first: node runlight-codex.mjs pair CODE."));
  if (!planNamed()) console.log("To see the steps of Codex's plan in Runlight too, run: node runlight-codex.mjs plan");
}

// Codex gives its model the plan tool only when config.toml asks for it (since a version between 0.150 and 0.155).
const PLAN_ON = "[tools.update_plan]\nenabled = true\n";
const readConfig = () => (existsSync(CONFIG_FILE) ? readFileSync(CONFIG_FILE, "utf8") : "");
const planNamed = () => /^[^#\n]*\bupdate_plan\b/m.test(readConfig());
function plan() {
  // A table at the end of the file changes nothing above it; where the file has one of its own, that is the user's to edit.
  const config = readConfig();
  if (planNamed() || /^\s*tools\s*=/m.test(config)) return console.log(`${CONFIG_FILE} has settings of its own for this. Nothing was changed; the plan is on when it has:\n${PLAN_ON}`);
  mkdirSync(HOME, { recursive: true });
  appendFileSync(CONFIG_FILE, `${!config || config.endsWith("\n") ? "" : "\n"}${config ? "\n" : ""}${PLAN_ON}`);
  console.log(`Codex's plan tool turned on in ${CONFIG_FILE}. It works from the next session on; Runlight shows the steps whenever Codex makes a plan.`);
}

function uninstall() {
  if (!existsSync(HOOKS_FILE)) return console.log("No hooks.json: nothing to take out.");
  const config = readHooks();
  if (!config) return brokenHooks();
  for (const event of Object.keys(config.hooks)) {
    config.hooks[event] = config.hooks[event].filter((g) => !ours(g));
    if (!config.hooks[event].length) delete config.hooks[event];
  }
  writeHooks(config);
  console.log(`Runlight's hooks taken out of ${HOOKS_FILE}.`);
}

function status() {
  console.log(`Runlight for Codex ${VERSION}.`);
  console.log(readToken() ? "Paired with Runlight." : "Not paired: in the Runlight app tap Pair, then run: node runlight-codex.mjs pair CODE");
  console.log(installed() ? `Hooks installed in ${HOOKS_FILE}.` : "Hooks not installed: node runlight-codex.mjs install");
}

/** Whether version a (x.y.z) is newer than b. */
const isNewer = (a, b) => {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};

// The newest script replaces this one in place (the hooks call it by its path, so they keep working), then, if its
// hooks are installed, the new script writes them again: a new version may name or time them differently.
async function update() {
  let text;
  try {
    const response = await fetch(NEWEST_URL, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) return fail(`Update failed (${response.status}).`);
    text = await response.text();
  } catch { return fail("Update failed: the Runlight repository could not be reached."); }
  const newest = text.match(/^const VERSION = "(\d+\.\d+\.\d+)";$/m)?.[1];
  if (!newest || !text.includes("runlight-codex.mjs")) return fail("Update failed: the download is not Runlight for Codex.");
  if (!isNewer(newest, VERSION)) return console.log(`Up to date (${VERSION}).`);
  writeFileSync(SCRIPT + ".new", text);
  renameSync(SCRIPT + ".new", SCRIPT);
  console.log(`Updated from ${VERSION} to ${newest}.`);
  if (!installed()) return;
  try { execFileSync(process.execPath, [SCRIPT, "install"], { stdio: "inherit" }); }
  catch { fail("Updated, but writing the hooks failed: run node runlight-codex.mjs install."); }
}

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

const [command, ...args] = process.argv.slice(2);
const commands = { hook, watch, plan, pair: () => pair(args[0], args.slice(1).join(" ")), install: () => install(args[0], args.slice(1).join(" ")), uninstall, status, update };
if (commands[command]) await commands[command]();
else console.log(readFileSync(SCRIPT, "utf8").split("\n").filter((l) => l.startsWith("//   ")).map((l) => l.slice(5)).join("\n"));
