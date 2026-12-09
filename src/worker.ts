import type { OrcaWorkerApi } from 'orca/worker'
import type { ChatBlock, ChatChoice, ChatReadResult, RunMark, ShellKind, TermState } from './protocol'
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

type ChatInfo = { title: string; workspaceId: string | null; sessionId: string; cwd: string | null }

const chatInfo = new Map<string, ChatInfo>()

async function shellCwd(orca: OrcaWorkerApi, key: string): Promise<string> {
  if (!chatInfo.has(key)) {
    try {
      await readCurrentChat(orca)
    } catch {}
  }
  const dir = chatInfo.get(key)?.cwd
  if (dir) {
    try {
      if ((await fs.stat(dir)).isDirectory()) return dir
    } catch {}
  }
  return homedir()
}

async function findOrcaChat(chat: ChatInfo | undefined): Promise<{ id: string; title: string } | null> {
  if (!chat) return null
  const out = await run(ORCA_CLI, ['agent', 'list', '--json'])
  const data = JSON.parse(out)
  const all = (data?.result?.agents ?? []).filter((a: any) => a.kind === 'chat' && a.agent === 'claude' && a.orcaSessionId)
  const sameWs = chat.workspaceId ? all.filter((a: any) => a.worktreeId === chat.workspaceId) : []
  const byTitle = (list: any[]) => (chat.title ? list.filter((a: any) => a.title === chat.title) : [])
  let pool: any[]
  if (sameWs.length === 1) pool = sameWs
  else if (sameWs.length > 1) pool = byTitle(sameWs).length ? byTitle(sameWs) : sameWs
  else pool = byTitle(all)
  if (pool.length === 0) return null
  pool.sort((a: any, b: any) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  return { id: pool[0].orcaSessionId, title: pool[0].title ?? '' }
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

const CHOICE_PREFIX = 'chat:'
let lastChatsNote = ''

async function pickChat(orca: OrcaWorkerApi): Promise<{
  ctx: { workspaceId?: string; displayName: string } | null
  chats: ChatChoice[]
  chosen: ChatChoice | null
  note: string
}> {
  const ctx = await orca.host.call('workspace.readContext')
  if (!ctx) return { ctx: null, chats: [], chosen: null, note: 'no focused workspace' }
  const notes: string[] = []
  let chats: ChatChoice[] = []
  try {
    const agents = (await orca.host.call('agents.list')).agents
    chats = agents
      .filter((a) => a.agent === 'claude' && a.sessionId)
      .map((a) => ({ sessionId: String(a.sessionId), title: a.title ?? '', state: a.state, startedAt: a.stateStartedAt ?? 0 }))
    notes.push(`agents.list: ${agents.length} agent(s), ${chats.length} claude chat(s)`)
  } catch (e) {
    notes.push(`agents.list failed: ${e instanceof Error ? e.message : String(e)}`)
  }
  if (chats.length === 0 && ctx.workspaceId) {
    try {
      const listed = await orca.host.call('agent.listSessions', { workspaceId: ctx.workspaceId, limit: 20 })
      chats = listed.sessions
        .filter((s) => s.agent === 'claude')
        .map((s) => ({ sessionId: s.sessionId, title: s.title, state: 'history', startedAt: s.updatedAt }))
      notes.push(`listSessions: ${chats.length} claude session(s)`)
    } catch (e) {
      notes.push(`listSessions failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  const seen = new Set<string>()
  chats = chats.filter((c) => (seen.has(c.sessionId) ? false : (seen.add(c.sessionId), true)))
  chats.sort((a, b) => b.startedAt - a.startedAt)
  const stored = ctx.workspaceId ? await orca.storage.get(CHOICE_PREFIX + ctx.workspaceId) : null
  const chosen = chats.find((c) => c.sessionId === stored) ?? chats[0] ?? null
  const note = `ws=${ctx.workspaceId ?? '-'} ${notes.join('; ')} chosen=${chosen?.sessionId ?? '-'}${stored && chosen?.sessionId === stored ? ' (stored)' : ''}`
  if (note !== lastChatsNote) {
    orca.log(`pickChat ${note}`)
    lastChatsNote = note
  }
  return { ctx, chats, chosen, note }
}

async function readCurrentChat(orca: OrcaWorkerApi): Promise<ChatReadResult> {
  const picked = await pickChat(orca)
  const ctx = picked.ctx
  if (!ctx) return { ok: false, error: 'no focused workspace' }
  const workspaceId = ctx.workspaceId ?? null
  const session = picked.chosen
  if (!session) {
    return { ok: false, error: `no claude chat in the focused workspace (${picked.note})`, workspaceId, workspaceName: ctx.displayName, chats: [] }
  }
  const path = await findTranscript(session.sessionId)
  if (!path) {
    return { ok: false, error: `no ${session.sessionId}.jsonl under ~/.claude/projects`, workspaceId, workspaceName: ctx.displayName, sessionId: session.sessionId, chats: picked.chats }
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
      const listedWs = await orca.host.call('workspace.list')
      cwd = listedWs.workspaces.find((w) => w.id === workspaceId)?.path || null
    } catch {
      cwd = null
    }
  }
  chatInfo.set(session.sessionId, { title: session.title, workspaceId, sessionId: session.sessionId, cwd })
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
    chats: picked.chats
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

  constructor(private orca: OrcaWorkerApi, readonly key: string) {}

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
    void kind
    this.kind = 'zsh'
    const c = Math.max(20, Math.min(500, Math.floor(cols)))
    const r = Math.max(5, Math.min(200, Math.floor(rows)))
    const dir = ensureZdot()
    const exec = 'exec /bin/zsh -il'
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
      this.orca.log(`term exit key=${this.key} code=${code}`)
      this.orca.panels.post('term.exit', { key: this.key, code })
    })
    this.orca.log(`term start key=${this.key} pid=${proc.pid} shell=${this.kind} size=${c}x${r} cwd=${cwd || homedir()}`)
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
      this.orca.panels.post('term.output', { key: this.key, data: data.slice(i, i + 60_000) })
    }
  }
}

const shells = new Map<string, Shell>()
let stopFollow: (() => void) | null = null

export default function activate(orca: OrcaWorkerApi): void {
  function shellFor(key: string): Shell {
    let s = shells.get(key)
    if (!s) {
      s = new Shell(orca, key)
      s.onFinish = (r) => notifyFinished(key, r)
      shells.set(key, s)
    }
    return s
  }

  function notifyFinished(key: string, r: { id: string; text: string; notify: boolean; code: number | null; seconds: number; out: string }): void {
    void (async () => {
      let notified = false
      let chat: string | undefined
      let error: string | undefined
      const info = chatInfo.get(key)
      try {
        const target = r.notify ? await findOrcaChat(info) : null
        if (!r.notify) {
          error = 'notification off'
        } else if (!target) {
          error = `no Orca chat in workspace ${info?.workspaceId ?? '?'} (title ${JSON.stringify(info?.title ?? '')})`
        } else {
          chat = target.title
          await run(ORCA_CLI, ['agent', 'send', `orca_session_id:${target.id}`, notifyText(r), '--json'])
          notified = true
        }
      } catch (e) {
        error = e instanceof Error ? e.message : String(e)
      }
      orca.log(`run.finished key=${key} id=${r.id} code=${r.code} seconds=${r.seconds.toFixed(1)} notified=${notified}${chat ? ` chat=${chat}` : ''}${error ? ` error=${error}` : ''}`)
      orca.panels.post('run.finished', { key, id: r.id, code: r.code, seconds: r.seconds, notified, chat, error })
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
      const picked = await pickChat(orca)
      const wsId = picked.ctx?.workspaceId ?? ''
      const session = picked.chosen
      let stamp = 'none'
      if (session) {
        const path = await findTranscript(session.sessionId)
        if (path) {
          const st = await fs.stat(path)
          stamp = `${path}:${st.size}:${st.mtimeMs}`
        }
      }
      const chatsKey = picked.chats.map((c) => `${c.sessionId}=${c.title}`).join(',')
      const key = `${wsId}|${session?.sessionId ?? ''}|${stamp}|${chatsKey}`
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

  orca.panels.handle('chat.choose', async ({ workspaceId, sessionId }) => {
    await orca.storage.set(CHOICE_PREFIX + workspaceId, sessionId)
    orca.log(`chat.choose ws=${workspaceId} session=${sessionId}`)
    return (await followTick(true)) ?? (await readCurrentChat(orca))
  })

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

  orca.panels.handle('term.attach', async ({ key, cols, rows, kind }) => {
    const shell = shellFor(key)
    if (!shell.state().running) shell.start(cols, rows, kind, await shellCwd(orca, key))
    return { ...shell.state(), key, backlog: shell.getBacklog() }
  })

  orca.panels.handle('term.input', async ({ key, data }) => ({ ok: shellFor(key).write(data) }))

  orca.panels.handle('term.resize', async ({ key, cols, rows }) => shellFor(key).resize(cols, rows))

  orca.panels.handle('term.run', async ({ key, id, text, notify }) => {
    const shell = shellFor(key)
    const prev = await readRuns(orca, id)
    shell.beginRun(id, text, notify !== false)
    if (!shell.write(shell.pasteFor(text))) return { ok: false, runs: prev, error: 'terminal not running' }
    const now = Date.now()
    const runs: RunMark = prev ? { count: prev.count + 1, first: prev.first, last: now } : { count: 1, first: now, last: now }
    await orca.storage.set(SENT_PREFIX + id, runs)
    orca.panels.post('block.sent', { id, runs })
    orca.log(`term.run key=${key} id=${id} bytes=${text.length} run=${runs.count}`)
    return { ok: true, runs }
  })

  orca.panels.handle('term.restart', async ({ key, cols, rows, kind }) => {
    const shell = shellFor(key)
    shell.stop()
    const cwd = await shellCwd(orca, key)
    await new Promise((r) => setTimeout(r, 300))
    shell.start(cols, rows, kind, cwd)
    return { ...shell.state(), key }
  })
}

export function deactivate(): void {
  stopFollow?.()
  for (const s of shells.values()) s.stop()
}
