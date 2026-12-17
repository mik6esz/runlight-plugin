# Runlight for Claude Code

The Claude Code plugin for **Runlight**, the Android app that shows how your Claude Code sessions are doing: which one is working, which one has a question or needs your permission, which one is waiting for you, and how many tasks are done. In a notification (a Live Update on Android 16+), in a bubble over other apps, in a quick settings tile and in a home screen widget.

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

## Commands

- `/runlight-pair CODE [name]` pairs this computer with a phone; on its own it tells whether the computer is paired.
- `/runlight-phones` lists the phones this computer reports to; `/runlight-phones remove NUMBER` unpairs one.
- `/runlight-log on` keeps the last 50 reports to the server (event, the start of the session id, delivered, retried or lost); `/runlight-log` shows them, `/runlight-log off` clears them.

## What leaves your computer

Only this: a random session id, the session's state, its title, the name of its folder, its tasks' titles and states, whether a reply ends with a question mark (yes or no), and every 10 minutes a sign that the session is open; when pairing, the computer's name. Never your prompts, code, files, tool inputs or outputs, or Claude's replies. The code in `reporter/hooks/register.ts` builds every report, and `reporter/tests/report.test.ts` checks that nothing else is sent. The server deletes a session 24 hours after its last event.

## Requirements

A recent Claude Code with plugin hooks modules (the desktop app or the CLI), and the Runlight app on an Android phone (8.0 or later).

## Updates

Claude Code updates the plugin when it refreshes the marketplace; to update by hand: `/plugin marketplace update runlight`, then restart Claude Code.

## Availability

Runlight relies on a server its author runs; it may stop working at any time.

## Contact

runlight@michalszustak.pl

## License

MIT, see [LICENSE](LICENSE).
