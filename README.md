# live-code

`live-code` is a Claude Code mod. Run `/live-code` and a pane titled "Live code" opens beside the chat. Every Read, Edit, Write and Bash call Claude makes after that is replayed in the pane at typing speed.

## What you see

- Line 1: `thinking`, `reading`, `editing`, `writing`, `running a command`, `idle` and a few more.
- Line 2: up to 5 file tabs, newest on the left.
- Rest of the pane: the file. `█` marks where Claude is typing. Write = typed from line 1, Edit = typed in place, Read = opened with nothing typed. The pane scrolls on its own to follow it.
- Bottom 4 lines: Claude's thinking, or its last sentence before the edit when the model streams none.

The pane never opens by itself. A new session starts with it shut, and until you run `/live-code` the mod hands every reply and tool call straight on. Shut the pane and the mod goes quiet again at Claude's next reply.

## How it works

All the code is in `hooks/register.tsx`.

- A `turn.step` hook first asks `$.ui.panes()` if the pane is up. If it is, the hook reads the reply while it streams and keeps the latest thinking or text. For a Write it also pulls `file_path` and `content` out of the half-finished JSON, so typing can start before the whole file has arrived.
- A `tool.call` hook queues the rest. A Bash command is queued when it starts. An Edit and a Read are queued when their results come back. An Edit uses `originalFile` from its result to find where the change sits, and types only the characters that differ.
- One 40 ms timer plays the queue, and nothing else writes the view. It types one or two characters per tick and pauses after spaces and line ends. It speeds up when a file is long or several jobs are waiting, so one job takes about 12 seconds at most.
- The pane draws from a single `$.state` value, declared in `types/index.d.ts`.

None of the hooks change anything. Chunks and tool results go on to Claude Code exactly as they came in. If the mod throws, the error is caught and the pane misses that one update.

## Install

In a Claude Code terminal session, type:

    /plugin install live-code --marketplace moodykhalif23/live-code

Say `y` when it asks `Add marketplace?`, then hit Enter on the user scope. After that `/live-code` opens the pane in any session.

From a shell it's `claude plugin install live-code --marketplace moodykhalif23/live-code`.

The desktop app has no `/plugin`: click + by the prompt box, then Plugins, add the marketplace `moodykhalif23/live-code`, add the plugin.

Tested on Claude Code 2.1.352.

## Working on it

Clone the repo, then run `claude --plugin-dir live-code` from the folder above it. The mod reloads whenever a turn edits one of its files.

The tests live in `tests/live-code.test.tsx`, 9 of them. Run these before you open a pull request:

    claude plugin test live-code
    claude plugin validate live-code

## Notes and limits

- Thinking shows only when the model streams it.
- A Write that is refused stops being typed, and the top line says "write not applied".
- NotebookEdit and tools that touch no file only change the top line.
- When the pane sits above the prompt, which is what a terminal under 110 columns gets, the thinking area is 2 lines instead of 4.
- VS Code: the pane lives in the Claude Code chat view, not in an editor tab (the extension has no call a mod could use to open one). Under 800px wide it squeezes in above the prompt box. At 800px or more it docks beside the chat, and its edge drags out to 70% of the view. So for a big pane, run "Claude Code: Open in New Tab" or pull the side bar wider. VS Code also ignores a mod's scroll calls, so off the terminal the pane draws just the rows its box has room for, the cursor row among them, and cuts long lines at the edge.

## Licence

MIT, see `LICENSE`.
