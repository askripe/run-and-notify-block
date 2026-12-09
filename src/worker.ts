import type { OrcaWorkerApi } from 'orca/worker'
import type { ChatBlock, ChatReadResult, RunMark, ShellKind, TermState } from './protocol'
import { promises as fs, mkdirSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

const LANGS = new Set(['bash', 'sh', 'zsh', 'shell'])
const FENCE = /```([A-Za-z0-9_+-]*)[^\n]*\n([\s\S]*?)```/g
const BACKLOG_MAX = 200_000
const FLUSH_MS = 100
const SENT_PREFIX = 'sent:'
const EXIT_MARK = '__ORCA_CHAT_RUN_EXIT__'
const FOLLOW_MS = 1500
const OSC_MARK = /\x1b\]777;orca-chat-run;(start|exit)(?:;(-?\d+))?\x07/g
const ORCA_CLI = '/Applications/Orca.app/Contents/Resources/bin/orca'
const NOTIFY_TAIL_LINES = 40
const FINISH_SETTLE_MS = 400

function run(cmd: string, args: string[], timeoutMs = 15_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${args[0] ?? ''}: ${err.message} ${String(stderr).trim()}`.trim()))
      else resolve(String(stdout))
    })
  })
}

async function findTty(rootPid: number): Promise<string | null> {
  const out = await run('/bin/ps', ['-axo', 'pid=,ppid=,tty='])
  const children = new Map<number, { pid: number; tty: string }[]>()
  for (const line of out.split('\n')) {
    const f = line.trim().split(/\s+/)
    if (f.length < 3) continue
    const pid = Number(f[0])
    const ppid = Number(f[1])
    if (!children.has(ppid)) children.set(ppid, [])
    children.get(ppid)!.push({ pid, tty: f[2] })
  }
  const queue = [rootPid]
  while (queue.length) {
    const p = queue.shift()!
    for (const c of children.get(p) ?? []) {
      if (/^ttys\d+$/.test(c.tty)) return c.tty
      queue.push(c.pid)
    }
  }
  return null
}

function ensureZdot(): string {
  const dir = join(tmpdir(), 'orca-chat-run-zdot')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '.zshenv'), '[ -f "$HOME/.zshenv" ] && source "$HOME/.zshenv"\n')
  writeFileSync(join(dir, '.zprofile'), '[ -f "$HOME/.zprofile" ] && source "$HOME/.zprofile"\n')
  writeFileSync(
    join(dir, '.zshrc'),
    [
      'ZDOTDIR="$HOME"',
      '[ -f "$HOME/.zshrc" ] && source "$HOME/.zshrc"',
      "__orca_chat_run_precmd() { local c=$?; printf '\\e]777;orca-chat-run;exit;%s\\a' \"$c\"; }",
      "__orca_chat_run_preexec() { printf '\\e]777;orca-chat-run;start\\a'; }",
      'precmd_functions=(__orca_chat_run_precmd $precmd_functions)',
      'preexec_functions=($preexec_functions __orca_chat_run_preexec)',
      ''
    ].join('\n')
  )
  writeFileSync(
    join(dir, 'bashrc'),
    [
      'if [ -f "$HOME/.bash_profile" ]; then source "$HOME/.bash_profile"; elif [ -f "$HOME/.bashrc" ]; then source "$HOME/.bashrc"; fi',
      '__orca_cr_armed=',
      '__orca_cr_inprompt=',
      '__orca_cr_save() { __orca_cr_code=$?; __orca_cr_inprompt=1; }',
      "__orca_cr_emit() { printf '\\033]777;orca-chat-run;exit;%s\\007' \"$__orca_cr_code\"; __orca_cr_inprompt=; __orca_cr_armed=1; }",
      '__orca_cr_preexec() {',
      '  [ -n "$__orca_cr_inprompt" ] && return',
      '  [ "$BASH_COMMAND" = "__orca_cr_save" ] && return',
      '  [ -n "$COMP_LINE" ] && return',
      "  if [ -n \"$__orca_cr_armed\" ]; then __orca_cr_armed=; printf '\\033]777;orca-chat-run;start\\007'; fi",
      '}',
      "trap '__orca_cr_preexec' DEBUG",
      'PROMPT_COMMAND="__orca_cr_save${PROMPT_COMMAND:+; $PROMPT_COMMAND}; __orca_cr_emit"',
      ''
    ].join('\n')
  )
  return dir
}

function plain(s: string): string {
  return s
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()][0-9A-Za-z]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '')
}

let lastChat: { title: string; workspaceId: string | null; sessionId: string; cwd: string | null } | null = null

async function shellCwd(orca: OrcaWorkerApi): Promise<string> {
  if (!lastChat) {
    try {
      await readCurrentChat(orca)
    } catch {}
  }
  const dir = lastChat?.cwd
  if (dir) {
    try {
      if ((await fs.stat(dir)).isDirectory()) return dir
    } catch {}
  }
  return homedir()
}

async function findOrcaChat(): Promise<{ id: string; title: string } | null> {
  if (!lastChat) return null
  const out = await run(ORCA_CLI, ['agent', 'list', '--json'])
  const data = JSON.parse(out)
  const chats = (data?.result?.agents ?? []).filter(
    (a: any) => a.kind === 'chat' && a.agent === 'claude' && a.title === lastChat!.title && a.orcaSessionId
  )
  if (chats.length === 0) return null
  const sameWs = chats.filter((a: any) => lastChat!.workspaceId && a.worktreeId === lastChat!.workspaceId)
  const pool = sameWs.length ? sameWs : chats
  pool.sort((a: any, b: any) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  return { id: pool[0].orcaSessionId, title: pool[0].title }
}

function notifyText(r: { id: string; text: string; code: number | null; seconds: number; out: string }): string {
  const [, uuid, index] = r.id.split(':')
  const lines = plain(r.out).replace(/\n+$/, '').split('\n')
  const tail = lines.slice(-NOTIFY_TAIL_LINES).join('\n')
  const cut = lines.length > NOTIFY_TAIL_LINES ? ` (last ${NOTIFY_TAIL_LINES} of ${lines.length} lines)` : ''
  return [
    `[Chat Run] Block ${String(uuid).slice(0, 8)}:${index} finished: exit ${r.code === null ? 'unknown' : r.code}, ${r.seconds.toFixed(1)} s.`,
    '',
    'Command:',
    '```bash',
    r.text,
    '```',
    '',
    `Output${cut}:`,
    '```',
    tail,
    '```'
  ].join('\n')
}

async function findTranscript(sessionId: string): Promise<string | null> {
  const root = join(homedir(), '.claude', 'projects')
  const dirs = await fs.readdir(root, { withFileTypes: true })
  for (const d of dirs) {
    if (!d.isDirectory()) continue
    const candidate = join(root, d.name, `${sessionId}.jsonl`)
    try {
      await fs.access(candidate)
      return candidate
    } catch {
      continue
    }
  }
  return null
}

function assistantTexts(entry: any): string[] {
  if (!entry || entry.type !== 'assistant' || !entry.message) return []
  const content = entry.message.content
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []
  return content.filter((c: any) => c && c.type === 'text' && typeof c.text === 'string').map((c: any) => c.text)
}

async function readRuns(orca: OrcaWorkerApi, id: string): Promise<RunMark | null> {
  const v: any = await orca.storage.get(SENT_PREFIX + id)
  if (typeof v === 'number') return { count: 1, first: v, last: v }
  if (v && typeof v.count === 'number') return { count: v.count, first: v.first, last: v.last }
  return null
}

async function readCurrentChat(orca: OrcaWorkerApi): Promise<ChatReadResult> {
  const ctx = await orca.host.call('workspace.readContext')
  if (!ctx) return { ok: false, error: 'no focused workspace' }
  const workspaceId = ctx.workspaceId ?? null
  const listed = await orca.host.call('agent.listSessions', workspaceId ? { workspaceId, limit: 20 } : { limit: 20 })
  const sessionsSeen = listed.sessions.slice(0, 10).map((s) => ({
    sessionId: s.sessionId,
    agent: s.agent,
    workspaceId: s.workspaceId,
    title: s.title
  }))
  const session = listed.sessions.find((s) => s.agent === 'claude')
  if (!session) {
    return { ok: false, error: 'no claude session for the focused workspace', workspaceId, workspaceName: ctx.displayName, sessionsSeen }
  }
  const path = await findTranscript(session.sessionId)
  if (!path) {
    return { ok: false, error: `no ${session.sessionId}.jsonl under ~/.claude/projects`, workspaceId, workspaceName: ctx.displayName, sessionId: session.sessionId, sessionsSeen }
  }
  const raw = await fs.readFile(path, 'utf8')
  const lines = raw.split('\n').filter((l) => l.trim() !== '')
  let badLines = 0
  let assistantMessages = 0
  let sessionCwd: string | null = null
  const blocks: ChatBlock[] = []
  for (const line of lines) {
    let entry: any
    try {
      entry = JSON.parse(line)
    } catch {
      badLines++
      continue
    }
    if (entry && typeof entry.cwd === 'string' && entry.cwd) sessionCwd = entry.cwd
    const texts = assistantTexts(entry)
    if (texts.length === 0) continue
    assistantMessages++
    let index = 0
    for (const text of texts) {
      for (const m of text.matchAll(FENCE)) {
        const lang = (m[1] || '').toLowerCase()
        if (LANGS.has(lang)) {
          const uuid = String(entry.uuid ?? '')
          blocks.push({ id: `${session.sessionId}:${uuid}:${index}`, uuid, index, lang, text: m[2].replace(/\n+$/, '') })
        }
        index++
      }
    }
  }
  const last = blocks.slice(-50)
  for (const b of last) {
    b.runs = await readRuns(orca, b.id)
  }
  let cwd = sessionCwd
  if (!cwd) {
    try {
      const wsId = session.workspaceId ?? workspaceId
      const listedWs = await orca.host.call('workspace.list')
      cwd = listedWs.workspaces.find((w) => w.id === wsId)?.path || null
    } catch {
      cwd = null
    }
  }
  lastChat = { title: session.title, workspaceId: session.workspaceId ?? workspaceId, sessionId: session.sessionId, cwd }
  orca.log(`chat.read session=${session.sessionId} path=${path} lines=${lines.length} blocks=${blocks.length}`)
  return {
    ok: true,
    workspaceId,
    workspaceName: ctx.displayName,
    sessionId: session.sessionId,
    sessionTitle: session.title,
    path,
    bytes: Buffer.byteLength(raw),
    lines: lines.length,
    badLines,
    assistantMessages,
    blocks: last,
    sessionsSeen
  }
}

class Shell {
  private proc: ChildProcessWithoutNullStreams | null = null
  private backlog = ''
  private pending = ''
  private timer: ReturnType<typeof setTimeout> | null = null
  private exitCode: number | null = null
  private innerExit: number | null = null
  private carry = ''
  private run: { id: string; text: string; notify: boolean; startedAt: number; started: boolean; out: string } | null = null
  onFinish: ((r: { id: string; text: string; notify: boolean; code: number | null; seconds: number; out: string }) => void) | null = null

  constructor(private orca: OrcaWorkerApi) {}

  beginRun(id: string, text: string, notify: boolean): void {
    this.run = { id, text, notify, startedAt: Date.now(), started: false, out: '' }
  }

  private finishTimer: ReturnType<typeof setTimeout> | null = null
  private lastCode: number | null = null

  private marker(kind: string, code: string | undefined): void {
    const run = this.run
    if (!run) return
    if (kind === 'start') {
      if (this.finishTimer) {
        clearTimeout(this.finishTimer)
        this.finishTimer = null
      }
      if (!run.started) {
        run.started = true
        run.startedAt = Date.now()
        run.out = ''
      }
      return
    }
    if (kind === 'exit' && run.started) {
      const n = code === undefined ? Number.NaN : Number.parseInt(code, 10)
      this.lastCode = Number.isNaN(n) ? null : n
      const endedAt = Date.now()
      if (this.finishTimer) clearTimeout(this.finishTimer)
      this.finishTimer = setTimeout(() => {
        this.finishTimer = null
        if (this.run !== run) return
        this.run = null
        this.onFinish?.({ id: run.id, text: run.text, notify: run.notify, code: this.lastCode, seconds: (endedAt - run.startedAt) / 1000, out: run.out })
      }, FINISH_SETTLE_MS)
    }
  }

  async resize(cols: number, rows: number): Promise<{ ok: boolean; tty?: string; error?: string }> {
    const pid = this.proc?.pid
    if (!pid) return { ok: false, error: 'terminal not running' }
    const c = Math.max(20, Math.min(500, Math.floor(cols)))
    const r = Math.max(5, Math.min(200, Math.floor(rows)))
    let tty: string | null = null
    for (let i = 0; i < 15 && !tty; i++) {
      tty = await findTty(pid)
      if (!tty) await new Promise((res) => setTimeout(res, 200))
    }
    if (!tty) return { ok: false, error: 'tty of the shell not found' }
    try {
      await run('/bin/stty', ['-f', `/dev/${tty}`, 'cols', String(c), 'rows', String(r)])
      return { ok: true, tty }
    } catch (e) {
      return { ok: false, tty, error: e instanceof Error ? e.message : String(e) }
    }
  }

  kind: ShellKind = 'zsh'

  state(): TermState {
    return { running: this.proc !== null, pid: this.proc?.pid ?? null, exitCode: this.exitCode, kind: this.proc ? this.kind : null }
  }

  pasteFor(text: string): string {
    return this.kind === 'zsh' ? `\x1b[200~${text}\x1b[201~\r` : `${text}\r`
  }

  start(cols: number, rows: number, kind?: ShellKind, cwd?: string): void {
    if (this.proc) return
    if (kind) this.kind = kind
    const c = Math.max(20, Math.min(500, Math.floor(cols)))
    const r = Math.max(5, Math.min(200, Math.floor(rows)))
    const dir = ensureZdot()
    const exec = this.kind === 'bash' ? `exec /bin/bash --rcfile '${dir}/bashrc' -i` : 'exec /bin/zsh -il'
    const inner = `stty cols ${c} rows ${r}; ${exec}`
    const outer = `cat | { /usr/bin/script -q /dev/null /bin/sh -c "$0"; printf '\\n${EXIT_MARK}%s\\n' "$?"; }`
    const proc = spawn('/bin/sh', ['-c', outer, inner], {
      cwd: cwd || homedir(),
      detached: true,
      env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', ZDOTDIR: dir, BASH_SILENCE_DEPRECATION_WARNING: '1' }
    })
    this.proc = proc
    this.exitCode = null
    proc.stdout.setEncoding('utf8')
    proc.stderr.setEncoding('utf8')
    proc.stdout.on('data', (d: string) => this.output(d))
    proc.stderr.on('data', (d: string) => this.output(d))
    this.innerExit = null
    proc.on('exit', (rawCode) => {
      const code = this.innerExit ?? rawCode
      this.flush()
      this.proc = null
      this.exitCode = code
      this.orca.log(`term exit code=${code}`)
      this.orca.panels.post('term.exit', { code })
    })
    this.orca.log(`term start pid=${proc.pid} shell=${this.kind} size=${c}x${r} cwd=${cwd || homedir()}`)
  }

  stop(): void {
    const pid = this.proc?.pid
    if (!pid) return
    try {
      process.kill(-pid, 'SIGHUP')
    } catch {
      this.proc?.kill('SIGHUP')
    }
  }

  write(data: string): boolean {
    if (!this.proc) return false
    this.proc.stdin.write(data)
    return true
  }

  getBacklog(): string {
    return this.backlog + this.pending
  }

  private output(d: string): void {
    const at = d.indexOf(EXIT_MARK)
    if (at >= 0) {
      const code = Number.parseInt(d.slice(at + EXIT_MARK.length), 10)
      this.innerExit = Number.isNaN(code) ? null : code
      d = d.slice(0, at)
      this.stop()
    }
    d = this.carry + d
    this.carry = ''
    const open = d.lastIndexOf('\x1b]777;')
    if (open >= 0 && d.indexOf('\x07', open) < 0) {
      this.carry = d.slice(open)
      d = d.slice(0, open)
    }
    d = d.replace(OSC_MARK, (_m, kind: string, code: string | undefined) => {
      this.marker(kind, code)
      return ''
    })
    if (this.run?.started) this.run.out = (this.run.out + d).slice(-100_000)
    this.pending += d
    if (!this.timer) this.timer = setTimeout(() => this.flush(), FLUSH_MS)
  }

  private flush(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (!this.pending) return
    const data = this.pending
    this.pending = ''
    this.backlog = (this.backlog + data).slice(-BACKLOG_MAX)
    for (let i = 0; i < data.length; i += 60_000) {
      this.orca.panels.post('term.output', { data: data.slice(i, i + 60_000) })
    }
  }
}

let current: Shell | null = null
let stopFollow: (() => void) | null = null

export default function activate(orca: OrcaWorkerApi): void {
  const shell = new Shell(orca)
  current = shell

  shell.onFinish = (r) => {
    void (async () => {
      let notified = false
      let chat: string | undefined
      let error: string | undefined
      try {
        const target = r.notify ? await findOrcaChat() : null
        if (!r.notify) {
          error = 'notification off'
        } else if (!target) {
          error = `no Orca chat titled ${JSON.stringify(lastChat?.title ?? '')}`
        } else {
          chat = target.title
          await run(ORCA_CLI, ['agent', 'send', `orca_session_id:${target.id}`, notifyText(r), '--json'])
          notified = true
        }
      } catch (e) {
        error = e instanceof Error ? e.message : String(e)
      }
      orca.log(`run.finished id=${r.id} code=${r.code} seconds=${r.seconds.toFixed(1)} notified=${notified}${chat ? ` chat=${chat}` : ''}${error ? ` error=${error}` : ''}`)
      orca.panels.post('run.finished', { id: r.id, code: r.code, seconds: r.seconds, notified, chat, error })
    })()
  }

  orca.panels.handle('chat.read', async () => {
    try {
      return await readCurrentChat(orca)
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      orca.log(`chat.read failed: ${message}`)
      return { ok: false, error: message }
    }
  })

  let followTimer: ReturnType<typeof setInterval> | null = null
  let followKey = ''
  let followBusy = false

  async function followTick(force: boolean): Promise<ChatReadResult | null> {
    if (followBusy) return null
    followBusy = true
    try {
      const ctx = await orca.host.call('workspace.readContext')
      const wsId = ctx?.workspaceId ?? ''
      const listed = await orca.host.call('agent.listSessions', wsId ? { workspaceId: wsId, limit: 20 } : { limit: 20 })
      const session = listed.sessions.find((s) => s.agent === 'claude')
      let stamp = 'none'
      if (session) {
        const path = await findTranscript(session.sessionId)
        if (path) {
          const st = await fs.stat(path)
          stamp = `${path}:${st.size}:${st.mtimeMs}`
        }
      }
      const key = `${wsId}|${session?.sessionId ?? ''}|${stamp}`
      if (!force && key === followKey) return null
      followKey = key
      const result = await readCurrentChat(orca)
      orca.panels.post('chat.update', result)
      return result
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      orca.log(`chat.follow failed: ${message}`)
      return { ok: false, error: message }
    } finally {
      followBusy = false
    }
  }

  orca.panels.handle('chat.follow', async () => {
    if (!followTimer) {
      followTimer = setInterval(() => void followTick(false), FOLLOW_MS)
      stopFollow = () => {
        if (followTimer) clearInterval(followTimer)
        followTimer = null
      }
    }
    return (await followTick(true)) ?? { ok: false, error: 'busy, try again' }
  })

  orca.panels.handle('term.attach', async ({ cols, rows, kind }) => {
    if (!shell.state().running) shell.start(cols, rows, kind, await shellCwd(orca))
    return { ...shell.state(), backlog: shell.getBacklog() }
  })

  orca.panels.handle('term.input', async ({ data }) => ({ ok: shell.write(data) }))

  orca.panels.handle('term.resize', async ({ cols, rows }) => shell.resize(cols, rows))

  orca.panels.handle('term.run', async ({ id, text, notify }) => {
    const prev = await readRuns(orca, id)
    shell.beginRun(id, text, notify !== false)
    if (!shell.write(shell.pasteFor(text))) return { ok: false, runs: prev, error: 'terminal not running' }
    const now = Date.now()
    const runs: RunMark = prev ? { count: prev.count + 1, first: prev.first, last: now } : { count: 1, first: now, last: now }
    await orca.storage.set(SENT_PREFIX + id, runs)
    orca.panels.post('block.sent', { id, runs })
    orca.log(`term.run id=${id} bytes=${text.length} run=${runs.count}`)
    return { ok: true, runs }
  })

  orca.panels.handle('term.restart', async ({ cols, rows, kind }) => {
    shell.stop()
    const cwd = await shellCwd(orca)
    await new Promise((r) => setTimeout(r, 300))
    shell.start(cols, rows, kind, cwd)
    return shell.state()
  })
}

export function deactivate(): void {
  stopFollow?.()
  current?.stop()
}
