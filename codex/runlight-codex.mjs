#!/usr/bin/env node
// Runlight for Codex: Codex's command hooks call this script, which sends each session's state to the Runlight server,
// the same events the Claude Code plugin sends (docs/codex.md). Nothing else leaves the computer: never a prompt, a
// reply, a command or a file; only the session id, its name in Codex, its folder's name, its state, its plan steps'
// titles and states, and whether a reply ended with a question mark.
//
//   node runlight-codex.mjs pair CODE [NAME]   pair this computer's Codex with the Runlight app (the code from Pair)
//   node runlight-codex.mjs install            add the hooks to Codex's hooks.json (then in Codex: /hooks, t)
//   node runlight-codex.mjs uninstall          take them out again
//   node runlight-codex.mjs status             paired or not, hooks installed or not, the version
//   node runlight-codex.mjs update             replace this script with the newest one from the Runlight repository
//   node runlight-codex.mjs hook               what the hooks run (reads Codex's hook event on stdin)
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER = process.env.RUNLIGHT_SERVER || "https://runlight.michalszustak.pl"; // the override is for tests
const TIMEOUT_MS = 4000;
/** This script's version: sent at pairing and at each session's start, so the app can tell an old one. */
const VERSION = "1.0.4";
const NEWEST_URL = process.env.RUNLIGHT_UPDATE_URL || "https://raw.githubusercontent.com/mik6esz/runlight-plugin/main/codex/runlight-codex.mjs"; // the override is for tests
const HOME = process.env.CODEX_HOME || join(homedir(), ".codex");
const TOKEN_FILE = join(HOME, "runlight.json");
const HOOKS_FILE = join(HOME, "hooks.json");
/** Codex's thread names: one JSON line per naming ({ id, thread_name, updated_at }), the newest line winning. */
const INDEX_FILE = join(HOME, "session_index.jsonl");
const INDEX_TAIL_BYTES = 256 * 1024;
const SCRIPT = resolve(fileURLToPath(import.meta.url));
const MARK = "runlight-codex.mjs";

const readToken = () => {
  try { return JSON.parse(readFileSync(TOKEN_FILE, "utf8")).deviceToken; } catch { return undefined; }
};

async function post(path, body, token) {
  const headers = { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
  return fetch(SERVER + path, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
}

/** The session's name in Codex, from the end of its session index (an append-only file, so only its tail is read). */
function threadName(id) {
  let fd;
  try {
    fd = openSync(INDEX_FILE, "r");
    const size = fstatSync(fd).size;
    const length = Math.min(size, INDEX_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString("utf8").split("\n");
    if (length < size) lines.shift(); // the first line may be cut
    for (let i = lines.length - 1; i >= 0; i--) {
      let entry;
      try { entry = JSON.parse(lines[i]); } catch { continue; }
      if (entry?.id === id && typeof entry.thread_name === "string" && entry.thread_name.trim()) return cut(entry.thread_name, 200);
    }
  } catch { /* no index yet: the app shows the folder */ } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return undefined;
}

// The server takes session ids of letters, digits and dashes, at most 64.
const sessionIdOf = (id) => String(id).replace(/[^A-Za-z0-9-]/g, "-").slice(0, 64);
const cut = (text, max) => String(text).trim().slice(0, max);

/** Codex's hook event → the Runlight event it means, in a list (empty for the others). */
function eventsFor(input) {
  const sessionId = sessionIdOf(input.session_id ?? "");
  if (!sessionId) return [];
  const project = input.cwd ? cut(basename(input.cwd), 100) || undefined : undefined;
  const title = input.hook_event_name === "SessionEnd" ? undefined : threadName(String(input.session_id));
  const base = { sessionId, ...(title ? { title } : {}), ...(project ? { project } : {}) };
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
      const reply = typeof input.last_assistant_message === "string" ? input.last_assistant_message.trim() : "";
      return [{ ...base, event: "stop", ...(reply.endsWith("?") ? { asks: true } : {}) }];
    }
    case "Interrupt":
      return [{ ...base, event: "stop" }];
    case "SessionEnd":
      return [{ sessionId, event: "end" }];
    default:
      return [];
  }
}

async function hook() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  let input = {};
  try { input = JSON.parse(raw); } catch { /* nothing to report */ }
  // Stop wants JSON on stdout when it exits 0; the other hooks would add any text to the model's context.
  if (input.hook_event_name === "Stop") process.stdout.write("{}\n");
  const token = readToken();
  if (!token) return;
  for (const event of eventsFor(input)) {
    try { await post("/api/events", event, token); } catch { /* the next event mends it */ }
  }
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
  if (!installed()) console.log("Next: node runlight-codex.mjs install, then in Codex type /hooks and press t to trust them.");
}

// The hooks this script needs, each running it once per event, in order (no async: events must not overtake each other).
// The status message is also the hook's name in Codex's /hooks list; SessionEnd and Interrupt allow at most 3 seconds.
const EVENTS = {
  SessionStart: { matcher: "startup|resume|clear|fork", name: "session start" },
  UserPromptSubmit: { name: "prompt" },
  PermissionRequest: { name: "permission request" },
  PostToolUse: { matcher: "^update_plan$", name: "plan update" },
  Stop: { name: "turn end" },
  Interrupt: { name: "interrupt", timeout: 3 },
  SessionEnd: { name: "session end", timeout: 3 },
};
const handler = ({ name, timeout = 5 }) =>
  ({ type: "command", command: `node "${SCRIPT}" hook`, timeout, statusMessage: `Runlight: ${name}` });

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

function install() {
  const config = readHooks();
  if (!config) return brokenHooks();
  for (const [event, spec] of Object.entries(EVENTS)) {
    const groups = (config.hooks[event] ?? []).filter((g) => !ours(g));
    groups.push({ ...(spec.matcher ? { matcher: spec.matcher } : {}), hooks: [handler(spec)] });
    config.hooks[event] = groups;
  }
  writeHooks(config);
  console.log(`Hooks added to ${HOOKS_FILE} (the old file kept as hooks.json.bak).`);
  console.log("Open Codex, type /hooks and press t on its first screen to trust all of Runlight's hooks, then start a session." + (readToken() ? "" : " Pair first: node runlight-codex.mjs pair CODE."));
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
const commands = { hook, pair: () => pair(args[0], args.slice(1).join(" ")), install, uninstall, status, update };
if (commands[command]) await commands[command]();
else console.log(readFileSync(SCRIPT, "utf8").split("\n").filter((l) => l.startsWith("//   ")).map((l) => l.slice(5)).join("\n"));
