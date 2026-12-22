# Run and Notify Block

An [Orca](https://github.com/stablyai/orca) plugin. It takes the shell code blocks from a Claude
native chat, runs the one you pick in an Orca terminal of that chat's workspace, mirrors the
terminal in a sidebar panel, and posts the result back to the chat. It works for workspaces on this
machine and on paired Orca servers.

## What it does

- **Lets you pick the chat.** Orca does not tell plugins which chat tab is selected, so the panel
  lists the Claude chats of the focused workspace and you choose one. The choice is remembered per
  workspace; the default is the newest chat that has a shell block (the newest one when none of the
  five newest has any). Compacting a chat makes it the newest, so the newest alone is not enough.
  - Workspace on this machine: the chats come from `agents.list`; the blocks from the chat's
    transcript `~/.claude/projects/*/<sessionId>.jsonl`.
  - Workspace on a paired Orca server (focused, or when Orca gives the plugin no focused
    workspace): the chats come from `orca agent list --environment <server>` for every saved
    environment; the blocks from `orca agent read --environment <server>`.
- **Follows that chat.** Every 1.5 s the worker re-checks the chat and re-reads it when it changed.
  It takes the ```` ```bash ````, `sh`, `zsh` and `shell` fences from assistant messages (the last
  50). A block's id is `<workspace id>:<hash of its text>:<n>`, the same from every machine.
- **One block at a time.** The **Chat Run** panel shows one block with ⏮ ◀ N/M ▶ ⏭. It opens on the
  last block and moves to the last one only when a new block appears.
- **One terminal per workspace.** **▶ Run** runs the block in the Orca terminal
  `chat-run-<workspace id, 8 chars>` of the chat's workspace, on the machine that holds the
  workspace. The worker finds it with `orca terminal list` (by its saved handle or by name) and
  creates it with `orca terminal create` only when there is none, so there is never more than one;
  a closed one is created again on the next run. For a paired server every call carries
  `--environment <server>`. The block goes in as one bracketed paste. **Restart shell** creates the
  terminal when there is none, or closes its tab and creates it again.
- **Mirrors the terminal.** The panel's xterm.js shows that terminal's screen
  (`orca terminal read --screen`, every 0.3 s, plain text). What you type in the panel is sent to
  the terminal in 50 ms batches (`orca terminal send`), enough to answer a prompt.
- **Marks repeated runs.** Each block keeps a run counter and the time of its last run
  (`✓ ran N× · last HH:MM:SS`). Running a block again is allowed and counted, but **▶ Run** stays
  disabled for 5 s after a run of that block (other blocks can be run at once), so a double click
  does not run it twice.
- **Reports to the chat.** With **Notify chat** on (the default), when the block finishes the worker
  sends the chat a message with the exit code, the duration, the terminal (name, handle, machine),
  the command and its output: the first 5 and the last 10 lines (`orca agent send`, with
  `--environment` for a paired server). The output is read from the terminal from a cursor taken
  just before the block was sent, without the echoed command and the final prompt. The end of a
  block and its exit code come from a shell hook the plugin types into the terminal when it
  creates it: after each command it prints a short line, `[chat-run rc=<code> n=<count>]`. The line
  stays visible in the terminal and is cut out of the message to the chat.
- **Runs blocks from the terminal itself** (for example from Orca's phone app, which shows no
  plugin panels). When it creates the terminal the plugin also writes `~/.orca-chat-run.js` and
  `~/.orca-chat-run.zsh` on that machine and defines three zsh commands there:
  - `crl` lists the numbered blocks of this workspace's default Claude chat (same rule as the panel);
  - `crr N` prints block N, runs it in this terminal and tells the chat the exit code and the
    duration (without the output: it stays in the terminal);
  - `crrl` does the same for the last block.

  They run the helper with Orca's own runtime (`ELECTRON_RUN_AS_NODE=1` on the Orca app) and read
  the chat with the local `orca` CLI, so nothing has to be installed.
- **Looks like Orca.** Colours and the monospace font come from the panel's `--orca-*` variables
  and follow theme changes.

The **Chat Blocks** panel is a plain list of the blocks found in the transcript.

## Limits

- The panel does not follow the selected chat tab by itself: Orca does not expose it to plugins
  ([stablyai/orca#44947](https://github.com/stablyai/orca/issues/44947)); pick the chat in the list.
- The plugin API cannot reach a paired server's workspaces (its terminal and agent calls go to this
  Orca's own runtime), so everything for a paired server goes through the Orca CLI with
  `--environment`. Each call starts a CLI process: the panel's screen and typing lag by a fraction
  of a second.
- The chat to notify on this machine is found in `orca agent list` by the workspace; with several
  chats in one workspace, by title, else the newest.
- The worker calls the Orca CLI at `/Applications/Orca.app/Contents/Resources/bin/orca` (macOS).

## Access it asks for

- `trusted-worker`: its own Node.js process with your user's access (it reads `~/.claude/projects`
  and calls the Orca CLI, which creates terminals, sends text to them and messages chats);
- `workspace:read`: the focused workspace;
- `agent:read`: the chats of the workspace and their session ids;
- `storage:own`: the chosen chat, the terminal handles, run marks and panel settings.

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
