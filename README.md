# Runlight for Claude Code and Codex

The Claude Code plugin and the Codex script for **Runlight**, the Android app that shows how your Claude Code and Codex sessions are doing: which one is working, which one has a question or needs your permission, which one is waiting for you, and how many tasks are done. In a notification (a Live Update on Android 16+), in a bubble over other apps, in a quick settings tile and in a home screen widget.

## Install

In Claude Code on your computer:

```
/plugin marketplace add mik6esz/runlight-plugin
/plugin install runlight@runlight
```

Then restart Claude Code, so the sessions already open load the plugin.

## Pair with your phone

1. In the Runlight app tap **Pair a computer**.
2. In any Claude Code session type the command the app shows: `/runlight-pair CODE`. A name for this computer may follow the code: `/runlight-pair CODE Laptop`.

More phones and computers pair the same way, each with each.

## Codex

Codex reports through its command hooks and one Node script, `codex/runlight-codex.mjs` (it needs Node.js 18 or later). Paste this into Codex; it asks to run the commands outside its sandbox, so allow it:

```
Install Runlight for Codex: in my home folder run this command, then node runlight-codex.mjs install there, and show me what they printed: node -e "fetch('https://raw.githubusercontent.com/mik6esz/runlight-plugin/main/codex/runlight-codex.mjs').then(r=>r.text()).then(t=>require('fs').writeFileSync('runlight-codex.mjs',t))"
```

Or run the two commands yourself in a new terminal (it starts in your home folder; the script stays there, and the hooks run it from that folder):

```
node -e "fetch('https://raw.githubusercontent.com/mik6esz/runlight-plugin/main/codex/runlight-codex.mjs').then(r=>r.text()).then(t=>require('fs').writeFileSync('runlight-codex.mjs',t))"
node runlight-codex.mjs install
```

Then restart Codex, type `/hooks` and press **t** on its first screen: that trusts all seven of Runlight's hooks (each named "Runlight: …") at once. In the Runlight app tap **Pair a computer** and ask Codex to run `node runlight-codex.mjs pair CODE` in your home folder (or run it in a terminal there). `node runlight-codex.mjs status` tells whether it is paired and installed, `update` replaces the script with the newest one (then trust the changed hooks again in `/hooks`), `uninstall` takes its hooks out of Codex's `hooks.json`.

## Commands

- `/runlight-pair CODE [name]` pairs this computer with a phone; on its own it tells whether the computer is paired.
- `/runlight-phones` lists the phones this computer reports to; `/runlight-phones remove NUMBER` unpairs one.
- `/runlight-log on` keeps the last 50 reports to the server (event, the start of the session id, delivered, retried or lost); `/runlight-log` shows them, `/runlight-log off` clears them.

## What leaves your computer

Only this: a random session id, the session's state, its title, the name of its folder, its tasks' titles and states, whether a reply ends with a question mark (yes or no), and every 10 minutes a sign that the session is open; when pairing, the computer's name; at pairing and at each session's start, the tool (Claude Code or Codex) and the plugin's or script's version. The Codex script sends the same (the session's title is its name in Codex, read from Codex's own session index), without the sign every 10 minutes (Codex runs hooks only on events). Never your prompts, code, files, tool inputs or outputs, or Claude's replies. The code in `reporter/hooks/register.ts` (and in `codex/runlight-codex.mjs` for Codex) builds every report, and `reporter/tests/report.test.ts` checks that nothing else is sent. The server deletes a session 24 hours after its last event.

## Requirements

A recent Claude Code with plugin hooks modules (the desktop app or the CLI), or Codex with Node.js 18 or later, and the Runlight app on an Android phone (8.0 or later).

## Updates

Claude Code updates the plugin when it refreshes the marketplace; to update by hand: `/plugin marketplace update runlight`, then restart Claude Code. For Codex: `node runlight-codex.mjs update` in your home folder.

## Availability

Runlight relies on a server its author runs; it may stop working at any time.

## Contact

runlight@michalszustak.pl

## License

MIT, see [LICENSE](LICENSE).
