# Run and Notify Block

An [Orca](https://github.com/stablyai/orca) plugin. It takes the shell code blocks from the Claude
native chat you work in, runs the one you pick in a terminal inside a sidebar panel, and posts the
result back to that chat.

## What it does

- **Follows the chat.** Every 1.5 s the worker reads the focused workspace, its newest Claude
  session (`agent.listSessions`) and that session's transcript
  `~/.claude/projects/*/<sessionId>.jsonl`. When the file changes it re-reads it and extracts the
  ```` ```bash ````, `sh`, `zsh` and `shell` fences from assistant messages (the last 50).
- **One block at a time.** The **Chat Run** panel shows one block with ⏮ ◀ N/M ▶ ⏭. It opens on the
  last block and moves to the last one only when a new block appears.
- **Runs it where you can see it.** The panel holds an xterm.js terminal backed by a persistent zsh
  or bash started by the worker (`/usr/bin/script` gives it a pty). **▶ Run** pastes the block into
  that shell: zsh gets one bracketed paste, bash 3.2 gets the lines one by one. You can also type in
  the terminal. The shell starts in the session's directory (the `cwd` recorded in the transcript),
  else in the workspace path, else in `~`; **Restart shell** picks it up again for the current chat.
- **Marks repeated runs.** Each block keeps a run counter and the time of its last run
  (`✓ ran N× · last HH:MM:SS`). Running a block again is allowed and counted.
- **Reports to the chat.** With **Notify chat** on (the default), when the block finishes the worker
  sends the chat a message with the exit code, the duration, the command and the last 40 output
  lines: `orca agent send <orca_session_id> … ` queues it behind the chat's current turn. The end of
  a block comes from invisible OSC 777 marks that the shell's hooks print (zsh `preexec`/`precmd`,
  bash `trap DEBUG`/`PROMPT_COMMAND`).
- **zsh or bash.** The switch restarts the panel's terminal with the chosen shell; your own
  `~/.zshenv`, `~/.zprofile`, `~/.zshrc` or `~/.bash_profile`/`~/.bashrc` are loaded first.
- **Looks like Orca.** Colours and the monospace font come from the panel's `--orca-*` variables
  and follow theme changes.

The **Chat Blocks** panel is a plain list of the blocks found in the transcript.

## Limits

- "The chat" is the newest Claude session of the focused workspace. With several chats in one
  workspace it may pick another one: Orca does not tell plugins which chat is selected
  ([stablyai/orca#44947](https://github.com/stablyai/orca/issues/44947)).
- The chat to notify is matched by its title in `orca agent list`; with several chats of the same
  title in one workspace the newest is used.
- The worker calls the Orca CLI at `/Applications/Orca.app/Contents/Resources/bin/orca`, so
  notifications work on macOS with Orca installed there.
- With bash, a block ends when no new command starts within 0.4 s after a prompt; the exit code is
  the last command's.

## Access it asks for

- `trusted-worker`: its own Node.js process with your user's access (it reads `~/.claude/projects`,
  starts the shell and calls the Orca CLI);
- `workspace:read`, `history:read`: the focused workspace and the list of agent sessions;
- `storage:own`: run marks and panel settings.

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
