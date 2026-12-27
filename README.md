# Runlight for Claude Code, Codex and Antigravity

The Claude Code plugin and the scripts for Codex and Antigravity for **Runlight**, the Android app that shows how your Claude Code, Codex and Antigravity sessions are doing: which one is working, which one has a question or needs your permission, which one is waiting for you, for how long, and how far a Codex plan is. In a notification (a Live Update on Android 16+), in a bubble over other apps, in a quick settings tile and in a home screen widget.

## Install

In Claude Code in a terminal on your computer:

```
/plugin install runlight --marketplace mik6esz/runlight-plugin
```

Confirm with <kbd>Y</kbd>, then <kbd>Enter</kbd>. Sessions already open load the plugin by themselves, and so does the desktop app, which uses the same plugins.

## Pair with your phone

1. In the Runlight app tap **Pair a computer**.
2. In any Claude Code session type the command the app shows: `/runlight-pair CODE`. A name for this computer may follow the code: `/runlight-pair CODE Laptop`.

More phones and computers pair the same way, each with each.

## Codex

Codex reports through its command hooks and one Node script, `codex/runlight-codex.mjs` (it needs Node.js 18 or later). On your computer, in a terminal in your home folder, paste the command the Runlight app shows under **Pair a computer**, with **Codex** chosen: it downloads the script, puts its hooks into Codex and pairs the computer (the script stays in that folder: the hooks run it from there). The same in steps, `CODE` being the code from the app:

```
node -e "fetch('https://runlight.michalszustak.pl/codex.mjs').then(r=>r.text()).then(t=>require('fs').writeFileSync('runlight-codex.mjs',t))"
node runlight-codex.mjs install CODE
```

Then restart Codex. When it shows **Hooks need review**, choose **Trust all and continue**: without that Codex runs none of Runlight's eight hooks (each named "Runlight: …") and nothing reaches the phone. If it doesn't show that, type `/hooks` and press <kbd>T</kbd> on its first screen; in the Codex app, trust them in **Settings > Hooks**. Another phone pairs with `node runlight-codex.mjs pair CODE` in the same terminal.

To see the steps of Codex's plan too, type `node runlight-codex.mjs plan` and restart Codex: it adds `[tools.update_plan] enabled = true` to Codex's `config.toml`, where the plan is off by default.

`node runlight-codex.mjs status` tells whether it is paired and installed, `update` replaces the script with the newest one (then trust the hooks again the same way, in case it brings a new one), `uninstall` takes its hooks out of Codex's `hooks.json`.

## Antigravity

Antigravity reports through its hooks and one Node script, `antigravity/runlight-antigravity.mjs` (it needs Node.js 22.13 or later). On your computer, in a terminal in your home folder, paste the command the Runlight app shows under **Pair a computer**, with **Antigravity** chosen: it downloads the script, puts its hooks into Antigravity and pairs the computer (the script stays in that folder: the hooks run it from there). The same in steps, `CODE` being the code from the app:

```
node -e "fetch('https://runlight.michalszustak.pl/antigravity.mjs').then(r=>r.text()).then(t=>require('fs').writeFileSync('runlight-antigravity.mjs',t))"
node runlight-antigravity.mjs install CODE
```

Then start a new conversation in Antigravity. Its hooks need no approval. Another phone pairs with `node runlight-antigravity.mjs pair CODE` in the same terminal.

`node runlight-antigravity.mjs status` tells whether it is paired and installed, `update` replaces the script with the newest one, `uninstall` takes its hooks out of Antigravity's `hooks.json`.

## Commands

- `/runlight-pair CODE [name]` pairs this computer with a phone; on its own it tells whether the computer is paired.
- `/runlight-phones` lists the phones this computer reports to; `/runlight-phones remove NUMBER` unpairs one.
- `/runlight-log on` keeps the last 50 reports to the server (event, the start of the session id, delivered, retried or lost); `/runlight-log` shows them, `/runlight-log off` clears them.

## What leaves your computer

Only this: a random session id, the session's state, its title, the name of its folder, its tasks' titles and states, whether a reply ends with a question mark (yes or no), and, every 10 minutes or less often, one sign for the whole computer with the ids of its open sessions; when an earlier session is opened again, how long ago its last reply ended; when pairing, the computer's name; at pairing and at each session's start, the tool (Claude Code, Codex or Antigravity) and the plugin's or script's version. The Codex script sends the same (the session's title is its name in Codex, read from Codex's own session index; while a turn lasts, one background hook also reads Codex's session file on your computer, only to tell that a command has finished, that Codex asks you something or that the turn has ended; when Codex wants a permission, the script looks there whether you are asked or Codex's automatic reviewer), without that sign (Codex runs hooks only on events). So does the Antigravity script, without tasks: while a turn lasts, it reads Antigravity's own databases on your computer, only for the session's title and to tell that Antigravity waits for you or that the turn has ended. In Claude Code, when a session has no title given by you, the plugin reads the end of its transcript file on your computer, only for the title Claude Code wrote there. Never your prompts, code, files, tool inputs or outputs, or the replies of Claude Code or Codex. The code in `reporter/hooks/register.ts` (and in `codex/runlight-codex.mjs` for Codex) builds every report, and `reporter/tests/report.test.ts` checks that nothing else is sent. The server deletes a session 24 hours after its last event. The whole policy: https://runlight.michalszustak.pl/privacy

## Requirements

Claude Code 2.1.345 or later (the desktop app or the CLI, not cloud sessions), Codex with Node.js 18 or later, or Antigravity with Node.js 22.13 or later, and the Runlight app on an Android phone (8.0 or later).

## Updates

Claude Code does not update this plugin by itself, unless you turn auto-update on for the marketplace `runlight` (`/plugin`, tab **Marketplaces**). The Runlight app tells you when a computer's plugin is out of date. To update it: `/plugin marketplace update runlight`, then `/reload-plugins` in the sessions already open. For Codex: `node runlight-codex.mjs update` in your home folder, then trust the hooks again as above, in case it brings a new one. For Antigravity: `node runlight-antigravity.mjs update` in the same folder.

## Availability

Runlight relies on a server its author runs; it may stop working at any time.

## Contact

runlight@michalszustak.pl

## License

MIT, see [LICENSE](LICENSE).
