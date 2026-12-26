#!/usr/bin/env node
// Runlight for Google Antigravity (its App, CLI and IDE): Antigravity's hooks call this script, which sends each
// session's state to the Runlight server, the same events the Claude Code plugin sends (docs/antigravity.md). Nothing
// else leaves the computer: never a prompt, a reply, a command or a file; only the session id, its title, its folder's
// name, its state, and whether a reply ended with a question mark.
//
//   node runlight-antigravity.mjs pair CODE [NAME]   pair this computer's Antigravity with the Runlight app (the code from Pair)
//   node runlight-antigravity.mjs install [CODE]     add the hooks to Antigravity's hooks.json, and pair with CODE
//   node runlight-antigravity.mjs uninstall          take them out again
//   node runlight-antigravity.mjs status             paired or not, hooks installed or not, the version
//   node runlight-antigravity.mjs update             replace this script with the newest one from the Runlight repository
//   node runlight-antigravity.mjs hook               what the hooks run (reads Antigravity's hook event on stdin)
import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER = process.env.RUNLIGHT_SERVER || "https://runlight.michalszustak.pl"; // the override is for tests
const TIMEOUT_MS = 3000; // with the wait in markTurn still within a hook's 5 s
/** This script's version: sent at pairing and at each session's start, so the app can tell an old one. */
const VERSION = "1.0.1";
const NEWEST_URL = process.env.RUNLIGHT_UPDATE_URL || "https://raw.githubusercontent.com/mik6esz/runlight-plugin/main/antigravity/runlight-antigravity.mjs"; // the override is for tests
const HOME = process.env.RUNLIGHT_GEMINI_DIR || join(homedir(), ".gemini"); // the override is for tests
const TOKEN_FILE = join(HOME, "runlight.json");
const HOOKS_FILE = join(HOME, "config", "hooks.json");
const TRANSCRIPT_TAIL_BYTES = 1024 * 1024; // the longest reply fits, whole
const SCRIPT = resolve(fileURLToPath(import.meta.url));
/** One small file for each running turn (its start and what its hooks saw, no content), shared by the hooks and the watcher. */
const TURNS = join(tmpdir(), "runlight-antigravity");

const readToken = () => {
  try { return JSON.parse(readFileSync(TOKEN_FILE, "utf8")).deviceToken; } catch { return undefined; }
};

async function post(path, body, token) {
  const headers = { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
  return fetch(SERVER + path, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
}

const cut = (text, max) => String(text).trim().slice(0, max);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// Antigravity's own databases, which Google does not document: a conversation's title, whether it runs, and whether a
// step waits for the user's permission. Only read; when that fails (an older Node, a changed table) the session merely
// loses its title and what no hook tells (watch, below).
async function query(file, sql, ...values) {
  let db;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    db = new DatabaseSync(file, { readOnly: true });
    return db.prepare(sql).all(...values);
  } catch { return undefined; } finally { try { db?.close(); } catch { /* never opened */ } }
}
async function summaryOf(dataDir, id) {
  const row = (await query(join(dataDir, "conversation_summaries.db"), "select title, status, not_fully_idle from conversation_summaries where conversation_id = ?", id))?.[0];
  return row && { ...row, title: cut(row.title ?? "", 200) }; // as it is sent, so the watcher compares like with like
}
const RUNNING = "CASCADE_RUN_STATUS_RUNNING";
const STEP_WAITING = 9; // for the user: a permission, or an answer to ask_question
const waitingSteps = async (dataDir, id) =>
  ((await query(join(dataDir, "conversations", `${id}.db`), "select idx from steps where status = ?", STEP_WAITING)) ?? []).map((step) => step.idx);

/** The last reply's last non-empty line, markdown marks aside, ends with a question mark (only that is ever told). */
function endsOnQuestion(transcript) {
  let fd;
  try {
    fd = openSync(transcript, "r");
    const size = fstatSync(fd).size;
    const length = Math.min(size, TRANSCRIPT_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    for (const line of buffer.toString("utf8").split("\n").reverse()) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; } // the last one is empty, the first may be cut
      if (entry.type !== "PLANNER_RESPONSE" || typeof entry.content !== "string") continue;
      const last = entry.content.split("\n").map((l) => l.replace(/[*_`>\s]+$/g, "").trim()).filter(Boolean).pop();
      return !!last && last.endsWith("?");
    }
  } catch { /* no transcript: a plain end of turn */ } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return false;
}

/** What every event of a hook's conversation needs; a subagent's belong to the conversation it works for. */
function sessionOf(input) {
  const id = String(input.conversationId ?? "");
  const folder = input.cwd || input.workspacePaths?.[0];
  return {
    id,
    root: String(input.rootConversationId || id),
    // <data dir>/brain/<conversation>/.system_generated/logs/transcript.jsonl; the App, the CLI and the IDE each have one.
    dataDir: input.transcriptPath ? resolve(dirname(input.transcriptPath), "..", "..", "..", "..") : "",
    project: folder ? cut(basename(folder), 100) || undefined : undefined,
  };
}

/** Sends the event with what the session is called and where it runs; gives back the title sent ("" for none yet). */
async function report(session, event, token) {
  const title = session.dataDir ? (await summaryOf(session.dataDir, session.root))?.title ?? "" : "";
  const body = { sessionId: session.root, ...(title ? { title } : {}), ...(session.project ? { project: session.project } : {}), ...event };
  try { await post("/api/events", body, token); } catch { /* the next event mends it */ }
  return title;
}

// A turn's file. Each hook that reports marks it anew (`mark`), so the watcher knows whether what it saw still holds.
const turnFile = (id) => join(TURNS, `${id}.json`);
const sendingFile = (id) => join(TURNS, `${id}.sending`);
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

const QUESTION_TOOL = "ask_question";

async function hook() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  // Antigravity reads JSON from every hook; an empty object changes nothing.
  process.stdout.write("{}\n");
  let input = {};
  try { input = JSON.parse(raw); } catch { /* nothing to report */ }
  const token = readToken();
  const session = sessionOf(input);
  const { id, root } = session;
  if (!token || ![id, root].every((v) => /^[A-Za-z0-9-]{1,64}$/.test(v))) return;
  const own = id === root;
  const isQuestion = input.toolCall?.name === QUESTION_TOOL;
  switch (input.hookEventName) {
    case "SessionStart":
      if (own) await report(session, { event: "start", version: VERSION }, token);
      return;
    case "PreInvocation": {
      // Before every call of the model; a turn's first one follows the user's prompt, or work done in the background.
      if (input.invocationNum !== 0) return;
      const turn = Date.now();
      await markTurn(id, { turn, ended: false, question: null });
      if (own) await report(session, { event: "prompt" }, token);
      if (session.dataDir) startWatch({ ...session, turn });
      return;
    }
    case "PreToolUse":
      if (!isQuestion) return;
      await markTurn(id, { question: input.stepIdx });
      return report(session, { event: "question" }, token);
    case "PostToolUse":
      if (!isQuestion) return;
      await markTurn(id, { question: null });
      return report(session, { event: "prompt" }, token);
    case "Stop":
      await markTurn(id, { ended: true });
      if (!own) return;
      // Commands it started still run: the session is not waiting for the user yet, and goes on by itself after them.
      if (input.fullyIdle === false) await report(session, { event: "background" }, token);
      else await report(session, { event: "stop", ...(endsOnQuestion(input.transcriptPath) ? { asks: true } : {}) }, token);
  }
}

// What no hook of Antigravity's tells: that a tool waits for the user's permission and that it was granted, that a turn
// ended by a refusal or stopped by the user, and the title, which comes a few seconds into the first turn. So each turn
// has a process of its own, which looks at Antigravity's databases until the turn ends.
const LOOK_MS = 500;
const GRANTED_AFTER_MS = 1200; // a refusal ends the turn within a second
const ENDED_AFTER_MS = 2000; // its Stop hook, if one comes, comes first and knows more
const START_WITHIN_MS = 10_000;
const BLIND_LOOKS = 10;
const WATCH_AT_MOST_MS = 12 * 60 * 60 * 1000;

function startWatch(spec) {
  const watcher = spawn(process.execPath, [SCRIPT, "watch", JSON.stringify(spec)], { detached: true, stdio: "ignore", windowsHide: true });
  watcher.on("error", () => { /* no process to spare: the hooks tell what they can */ });
  watcher.unref();
}

async function watch(json) {
  const { turn, ...session } = JSON.parse(json);
  const { dataDir, id, root } = session;
  const own = id === root;
  const token = readToken();
  if (!token) return;
  const started = Date.now();
  let title = (await summaryOf(dataDir, root))?.title ?? "";
  let blind = 0, lost = 0, ran = false;
  let waiting = false, notAskingSince, notRunningSince;

  /** Reports what was seen unless a hook has told something newer since; whether it did. */
  const tell = async (event, seen) => {
    try { writeFileSync(sendingFile(id), ""); } catch { return false; }
    const holds = readTurn(id)?.mark === seen;
    if (holds) title = await report(session, event, token);
    rmSync(sendingFile(id), { force: true });
    return holds;
  };

  while (Date.now() - started < WATCH_AT_MOST_MS) {
    await sleep(LOOK_MS);
    const now = Date.now();
    const mine = readTurn(id);
    if (!mine) { if (++lost > BLIND_LOOKS) return; continue; } // being written, or gone
    if (mine.turn !== turn) return; // the next turn has its own
    if (mine.ended) {
      // A subagent's end says nothing of the session's, but ends the subagent's wait.
      if (!own && waiting && !(await tell({ event: "prompt" }, mine.mark))) continue;
      break;
    }
    const summary = await summaryOf(dataDir, id);
    if (!summary) { if (++blind > BLIND_LOOKS) break; continue; }
    lost = blind = 0;

    if (summary.status !== RUNNING) {
      notRunningSince ??= now;
      if (now - notRunningSince < (ran ? ENDED_AFTER_MS : START_WITHIN_MS)) continue;
      const event = !own ? (waiting ? "prompt" : undefined) : summary.not_fully_idle ? "background" : "stop";
      if (event && !(await tell({ event }, mine.mark))) continue;
      break;
    }
    ran = true;
    notRunningSince = undefined;

    if ((await waitingSteps(dataDir, id)).some((step) => step !== mine.question)) {
      notAskingSince = undefined;
      if (!waiting && (await tell({ event: "permission" }, mine.mark))) waiting = true;
      continue;
    }
    if (waiting) {
      notAskingSince ??= now;
      if (now - notAskingSince >= GRANTED_AFTER_MS && (await tell({ event: "prompt" }, mine.mark))) waiting = false;
      continue;
    }
    if (own && summary.title && summary.title !== title && !Number.isInteger(mine.question)) await tell({ event: "prompt" }, mine.mark);
  }
  if (readTurn(id)?.turn === turn) rmSync(turnFile(id), { force: true });
}

async function pair(code, name) {
  if (!code) return fail("Usage: node runlight-antigravity.mjs pair CODE [NAME] (the code from Pair in the Runlight app).");
  const current = readToken();
  let response;
  try {
    response = await post("/api/pair/claim", { code, name: cut(name || hostname(), 100), source: "antigravity", version: VERSION }, current);
  } catch { return fail("Pairing failed: the Runlight server could not be reached."); }
  if (response.status === 404) return fail("That code is wrong or has expired; ask the app for a new one.");
  if (!response.ok) return fail(`Pairing failed (${response.status}); try again in a moment.`);
  const { deviceToken } = await response.json();
  if (!deviceToken) return fail("Pairing failed: the server sent no token.");
  mkdirSync(HOME, { recursive: true });
  writeFileSync(TOKEN_FILE, JSON.stringify({ deviceToken }, null, 2) + "\n", { mode: 0o600 });
  console.log(deviceToken === current ? "Paired: Antigravity here now reports to that phone as well." : "Paired: Antigravity here now reports its sessions to Runlight.");
  if (!installed()) console.log("Next: node runlight-antigravity.mjs install");
}

// Antigravity's hooks.json holds one entry per name; this is ours. Every hook runs the script and waits for it, so the
// events reach the server in order.
const ENTRY = "runlight";
const handler = () => ({ type: "command", command: `node "${SCRIPT}" hook`, timeout: 5 });
const entry = () => ({
  SessionStart: [handler()],
  PreInvocation: [handler()],
  PreToolUse: [{ matcher: `^${QUESTION_TOOL}$`, hooks: [handler()] }],
  PostToolUse: [{ matcher: `^${QUESTION_TOOL}$`, hooks: [handler()] }],
  Stop: [handler()],
});

function readHooks() {
  if (!existsSync(HOOKS_FILE)) return {};
  try {
    const parsed = JSON.parse(readFileSync(HOOKS_FILE, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
  } catch { return undefined; }
}
const installed = () => !!readHooks()?.[ENTRY];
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
  writeHooks({ ...config, [ENTRY]: entry() });
  console.log(`Hooks added to ${HOOKS_FILE} (an old file is kept as hooks.json.bak).`);
  if (code) await pair(code, name);
  console.log("Start a new conversation in Antigravity (App, CLI or IDE)." + (readToken() ? "" : " Pair first: node runlight-antigravity.mjs pair CODE."));
}

function uninstall() {
  if (!existsSync(HOOKS_FILE)) return console.log("No hooks.json: nothing to take out.");
  const config = readHooks();
  if (!config) return brokenHooks();
  delete config[ENTRY];
  writeHooks(config);
  console.log(`Runlight's hooks taken out of ${HOOKS_FILE}.`);
}

function status() {
  console.log(`Runlight for Antigravity ${VERSION}.`);
  console.log(readToken() ? "Paired with Runlight." : "Not paired: in the Runlight app tap Pair, then run: node runlight-antigravity.mjs pair CODE");
  console.log(installed() ? `Hooks installed in ${HOOKS_FILE}.` : "Hooks not installed: node runlight-antigravity.mjs install");
}

/** Whether version a (x.y.z) is newer than b. */
const isNewer = (a, b) => {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};

// The newest script replaces this one in place (the hooks call it by its path, so they keep working), then, if its
// hooks are installed, the new script writes them again: a new version may need other hooks.
async function update() {
  let text;
  try {
    const response = await fetch(NEWEST_URL, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) return fail(`Update failed (${response.status}).`);
    text = await response.text();
  } catch { return fail("Update failed: the Runlight repository could not be reached."); }
  const newest = text.match(/^const VERSION = "(\d+\.\d+\.\d+)";$/m)?.[1];
  if (!newest || !text.includes("runlight-antigravity.mjs")) return fail("Update failed: the download is not Runlight for Antigravity.");
  if (!isNewer(newest, VERSION)) return console.log(`Up to date (${VERSION}).`);
  writeFileSync(SCRIPT + ".new", text);
  renameSync(SCRIPT + ".new", SCRIPT);
  console.log(`Updated from ${VERSION} to ${newest}.`);
  if (!installed()) return;
  try { execFileSync(process.execPath, [SCRIPT, "install"], { stdio: "inherit" }); }
  catch { fail("Updated, but writing the hooks failed: run node runlight-antigravity.mjs install."); }
}

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

const [command, ...args] = process.argv.slice(2);
const commands = { hook, watch: () => watch(args[0]), pair: () => pair(args[0], args.slice(1).join(" ")), install: () => install(args[0], args.slice(1).join(" ")), uninstall, status, update };
if (commands[command]) await commands[command]();
else console.log(readFileSync(SCRIPT, "utf8").split("\n").filter((l) => l.startsWith("//   ")).map((l) => l.slice(5)).join("\n"));
