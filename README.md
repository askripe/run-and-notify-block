# Run and Notify Block

An [Orca](https://github.com/stablyai/orca) plugin. It takes the shell code blocks from the Claude
native chat you work in, runs the one you pick in a terminal inside a sidebar panel, and posts the
result back to that chat.

## What it does

- **Lets you pick the chat.** Orca does not tell plugins which chat tab is selected, so the panel
  lists the Claude chats of the focused workspace (`agents.list`; `agent.listSessions` as a
  fallback) and you choose one. The choice is remembered per workspace; the default is the newest.
- **Follows that chat.** Every 1.5 s the worker re-checks the focused workspace and the chosen
  chat's transcript `~/.claude/projects/*/<sessionId>.jsonl`. When the file changes it re-reads it
  and extracts the ```` ```bash ````, `sh`, `zsh` and `shell` fences from assistant messages (the
  last 50).
- **One block at a time.** The **Chat Run** panel shows one block with ⏮ ◀ N/M ▶ ⏭. It opens on the
  last block and moves to the last one only when a new block appears.
- **One terminal per chat.** The panel holds an xterm.js terminal; behind it each chat has its own
  persistent zsh started by the worker (`/usr/bin/script` gives it a pty). Switching the workspace
  or the chat switches the terminal, with that chat's earlier output. **▶ Run** pastes the block
  into the chat's shell as one bracketed paste; you can also type in the terminal. The shell starts
  in the session's directory (the `cwd` recorded in the transcript), else in the workspace path,
  else in `~`; **Restart shell** restarts the current chat's shell.
- **Marks repeated runs.** Each block keeps a run counter and the time of its last run
  (`✓ ran N× · last HH:MM:SS`). Running a block again is allowed and counted.
- **Reports to the chat.** With **Notify chat** on (the default), when the block finishes the worker
  sends the chat a message with the exit code, the duration, the command and the last 40 output
  lines: `orca agent send <orca_session_id> … ` queues it behind the chat's current turn. The end of
  a block comes from invisible OSC 777 marks that zsh `preexec`/`precmd` hooks print; your own
  `~/.zshenv`, `~/.zprofile` and `~/.zshrc` are loaded first.
- **Looks like Orca.** Colours and the monospace font come from the panel's `--orca-*` variables
  and follow theme changes.

The **Chat Blocks** panel is a plain list of the blocks found in the transcript.

## Limits

- The panel does not follow the selected chat tab by itself: Orca does not expose it to plugins
  ([stablyai/orca#44947](https://github.com/stablyai/orca/issues/44947)); pick the chat in the list.
- The chat to notify is found in `orca agent list` by the workspace; with several chats in one
  workspace, by title, else the newest.
- Local workspaces only: the worker runs on the desktop machine and reads that machine's
  transcripts and starts its shells there.
- The worker calls the Orca CLI at `/Applications/Orca.app/Contents/Resources/bin/orca`, so
  notifications work on macOS with Orca installed there.

## Access it asks for

- `trusted-worker`: its own Node.js process with your user's access (it reads `~/.claude/projects`,
  starts the shells and calls the Orca CLI);
- `workspace:read`: the focused workspace;
- `agent:read`: the chats of the workspace and their session ids;
- `history:read`: the list of agent sessions (fallback);
- `storage:own`: the chosen chat, run marks and panel settings.

## Install for development

```sh
orca plugin validate .
orca plugin dev load . --json
```

The second command prints the approval fingerprint; run it again with `--approve <fingerprint>`.
After code edits: `orca plugin dev reload`.

## Third-party code

`vendor/` holds [xterm.js](https://github.com/xtermjs/xterm.js) 5.5.0 and `@xterm/addon-fit` 0.10.0
(MIT, see `vendor/xterm.LICENSE`).
