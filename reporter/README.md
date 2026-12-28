# Runlight

See on your Android phone how your Claude Code sessions are doing: which one is working, which one asks you something or needs your permission, which one waits for you, and for how long. Runlight shows it in a bubble over other apps, in a notification, in a quick settings tile and in a home screen widget.

This plugin is the part on your computer: it reports each session's state to the Runlight server, which passes it on to the phones you paired. It only reports: it changes nothing in your sessions, and nothing can be typed or approved from the phone.

## What you need

- Claude Code 2.1.345 or later, in a terminal or in the desktop app (not cloud sessions).
- The free app [Runlight on Google Play](https://play.google.com/store/apps/details?id=pl.michalszustak.runlight), on Android 8.0 or later. No sign-in and no e-mail address: the app makes an anonymous account by itself.

## Install

In Claude Code in a terminal:

```
/plugin install runlight --marketplace mik6esz/runlight-plugin
```

Sessions already open load the plugin by themselves, and so does the desktop app, which uses the same plugins.

## Pair your phone

1. In the Runlight app tap **Pair a computer**. It shows a code, valid for an hour.
2. In any Claude Code session type `/runlight-pair CODE`, with that code.

Your open sessions appear on the phone with their next change. More phones and computers pair the same way.

## Examples

- **Hand over a long task and leave the desk.** Ask for a big refactoring, lock the screen and go for a coffee: the bubble shows "Working" and turns to "Waiting for you" when the reply is there.
- **Don't keep a permission prompt waiting.** Claude Code asks whether it may run a command while you read something on the phone: Runlight shows that this session needs your permission, so you know it is time to go back.
- **Keep an eye on several sessions.** With three projects open at once, the list shows each by its title and folder, with its state and how long it has been in it.

## Commands

- `/runlight-pair CODE [name]` pairs this computer with a phone; the name is how the phone calls this computer. On its own it tells whether the computer is paired.
- `/runlight-phones` lists the phones this computer reports to; `/runlight-phones remove NUMBER` unpairs one.
- `/runlight-log on` keeps the last 50 reports on this computer (event, the start of the session id, delivered or lost); `/runlight-log` shows them, `/runlight-log off` clears them.

## What it sends, and where

Until you pair a phone, the plugin sends nothing. Then it sends to one address only, `https://runlight.michalszustak.pl`, a server run by the author of Runlight:

- a random session id and the session's state (working, waiting for you, needs permission, work in the background and so on);
- the session's title and the name of its folder (the last part of the path only);
- the titles and states of the tasks on the session's task list, when it has one;
- whether a reply ends with a question mark (yes or no);
- when an earlier session is opened again, how long ago its last reply ended;
- every 10 minutes or less often, one sign for the whole computer with the ids of its open sessions;
- at pairing, the code, the tool (Claude Code) and the computer's name (the one you typed, else the system's); at pairing and at a session's start, the plugin's version.

It never sends your prompts, Claude's replies, code, file contents, tool inputs or outputs, or full paths.

What it reads on your computer: the events Claude Code hands to plugins, the computer's name and, when a session has no title given by you, the end of that session's transcript file, only to find the title Claude Code wrote there. The key it gets at pairing is kept in Claude Code's own storage for plugins.

The server deletes a session 24 hours after its last event and everything about a computer when you unpair its last phone. No ads, no analytics, no profiling. The whole policy: https://runlight.michalszustak.pl/privacy

## What the code does with what it sees

The plugin only watches. None of its hooks blocks, answers, approves or changes anything: each looks at the event, may send the report listed above, and passes the event on as it came.

| Hook | When it runs | What it does |
|---|---|---|
| Permission check (`PreToolUse`), questions and plans only | Claude asks you to pick an answer or to approve a plan | Reports that the session has a question. It decides nothing: the check goes on without it. For every other tool it does not run |
| Permission check (`PreToolUse`), the desktop app's closing card only | The card shown at the end of a turn | Notes on this computer whether the card asks you something (yes or no). It decides nothing |
| Session start and end, your prompt sent | As named | Reports the state, with the session's title and folder name. It adds nothing to the session or to its instructions, and never sends the prompt |
| After a tool call | A question was answered, or a task on the task list changed | Reports the answer as "working again" without its text, and the task's title and state. Every other call it lets pass unread |
| Notification, session state | A permission prompt opens or is answered | Reports that the session needs your permission, or that it works again; never for what |
| End of a turn, an interruption, an error | As named | Reports that the session waits for you, or that work it started still runs in the background; never which work. Of the reply it checks only whether the last line ends with a question mark |
| Commands | You type `/runlight-pair`, `/runlight-phones` or `/runlight-log` | Answers these three commands of its own; it never sees any other |

- **It runs nothing:** no commands, no programs, no tools, no agents, no calls to a model.
- **The server cannot make it do anything.** From the server's answers it takes only: whether a report was accepted, how often to send the sign of life, the key at pairing and, when you ask for it, the list of your phones.
- **It contacts one host only,** `runlight.michalszustak.pl`, at three addresses: `/api/events` (the reports), `/api/pair/claim` (pairing) and `/api/phones` (your list of phones, and unpairing one).
- **It reads the conversation in two places, and sends neither:** the reply's last line, for the question mark, and the session's transcript file, for the title Claude Code wrote into it. Only the title leaves the computer.

All of it is in one readable file, [hooks/register.ts](hooks/register.ts), and [tests/report.test.ts](tests/report.test.ts) checks that nothing else is sent.

## When something is wrong

- **The phone shows no sessions:** `/runlight-pair` tells whether this computer is paired. Only sessions that change after pairing appear, so send a message in one.
- **"That code is wrong or has expired":** take a new one in the app; a code is valid for an hour.
- **Still nothing:** turn on `/runlight-log on`, send a message, and look at `/runlight-log`: it says whether the report was delivered.

## Support and security

Questions, problems and reports of security holes: runlight@michalszustak.pl

Runlight is made by MS Creations. It is not made, sponsored or endorsed by Anthropic. The license is MIT.
