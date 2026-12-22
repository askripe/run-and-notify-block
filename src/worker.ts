import type { OrcaWorkerApi } from 'orca/worker'
import type { ChatBlock, ChatChoice, ChatReadResult, RunMark, ShellKind, TermState } from './protocol'
import { promises as fs, mkdirSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'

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

function wsidOf(workspaceId: string): string {
  const ws = String(workspaceId ?? '')
  return (/(?:workspace:|folder:)([0-9a-f-]+)$/.exec(ws)?.[1] ?? ws.split('::')[0]).slice(0, 8)
}

function blockOf(workspaceId: string, raw: string, lang: string, seen: Map<string, number>): ChatBlock {
  const text = raw.replace(/\n+$/, '')
  const h = createHash('sha1').update(text).digest('hex').slice(0, 12)
  const k = seen.get(h) ?? 0
  seen.set(h, k + 1)
  return { id: `${wsidOf(workspaceId)}:${h}:${k}`, uuid: h, index: k, lang, text }
}

const NOTIFY_HEAD = 5
const NOTIFY_TAIL = 10

function cleanOut(out: string, text: string): string {
  let lines = out.split('\n').map((l) => l.replace(/\s+$/, ''))
  const first = text.split('\n')[0].trim()
  const echo = first ? lines.slice(0, 5).findIndex((l) => l.includes(first)) : -1
  if (echo >= 0) lines = lines.slice(echo + 1 + Math.max(0, text.split('\n').length - 1))
  while (lines.length && lines[lines.length - 1] === '') lines.pop()
  if (lines.length && /[%$#>]$/.test(lines[lines.length - 1]) && /\S+@\S+/.test(lines[lines.length - 1])) lines.pop()
  while (lines.length && lines[lines.length - 1] === '') lines.pop()
  return lines.join('\n')
}

function notifyText(r: { id: string; text: string; code: number | null; seconds: number; out: string; terminal?: string }): string {
  const [, uuid, index] = r.id.split(':')
  const lines = plain(r.out).replace(/\n+$/, '').split('\n')
  let shown: string[]
  let cut = ''
  if (lines.length > NOTIFY_HEAD + NOTIFY_TAIL) {
    const skipped = lines.length - NOTIFY_HEAD - NOTIFY_TAIL
    shown = [...lines.slice(0, NOTIFY_HEAD), `... (${skipped} lines skipped) ...`, ...lines.slice(-NOTIFY_TAIL)]
    cut = ` (first ${NOTIFY_HEAD} and last ${NOTIFY_TAIL} of ${lines.length} lines)`
  } else {
    shown = lines
  }
  return [
    `[Chat Run] Block ${String(uuid).slice(0, 8)}:${index} finished: exit ${r.code === null ? 'unknown' : r.code}, ${r.seconds.toFixed(1)} s.`,
    ...(r.terminal ? [`Terminal: ${r.terminal}`] : []),
    '',
    'Command:',
    '```bash',
    r.text,
    '```',
    '',
    `Output${cut}:`,
    '```',
    shown.join('\n'),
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
const REMOTE_KEY = 'remote'
const REMOTE_CACHE_MS = 3000
let lastChatsNote = ''
let remoteCache: { at: number; chats: ChatChoice[] } = { at: 0, chats: [] }

async function cliJson(args: string[], timeoutMs = 20_000): Promise<any> {
  const out = await run(ORCA_CLI, [...args, '--json'], timeoutMs)
  const data = JSON.parse(out)
  if (data && data.ok === false) throw new Error(`orca ${args.slice(0, 2).join(' ')}: ${data.error?.code ?? ''} ${data.error?.message ?? ''}`.trim())
  return data?.result
}

const canonicalIds = new Map<string, string>()

async function canonicalWorkspaceId(ws: string | undefined): Promise<string | undefined> {
  if (!ws || !ws.startsWith('identity:')) return ws
  const known = canonicalIds.get(ws)
  if (known) return known
  try {
    const id = (await cliJson(['worktree', 'show', '--worktree', ws]))?.worktree?.id
    if (!id) return ws
    canonicalIds.set(ws, String(id))
    return String(id)
  } catch {
    return ws
  }
}

async function remoteChats(): Promise<ChatChoice[]> {
  if (Date.now() - remoteCache.at < REMOTE_CACHE_MS) return remoteCache.chats
  const envs = (await cliJson(['environment', 'list']))?.environments ?? []
  const chats: ChatChoice[] = []
  for (const env of envs) {
    const host = String(env.id)
    const hostName = String(env.name ?? env.id)
    try {
      const agents = (await cliJson(['agent', 'list', '--environment', host]))?.agents ?? []
      for (const a of agents) {
        if (a.kind !== 'chat' || a.agent !== 'claude' || !a.orcaSessionId) continue
        chats.push({
          sessionId: `remote:${host}:${a.orcaSessionId}`,
          title: a.title ?? '',
          state: a.state ?? '',
          startedAt: a.updatedAt ?? 0,
          host,
          hostName,
          orcaId: a.orcaSessionId,
          workspaceId: a.worktreeId ?? ''
        })
      }
    } catch {}
  }
  chats.sort((a, b) => b.startedAt - a.startedAt)
  remoteCache = { at: Date.now(), chats }
  return chats
}

function hasShellBlock(text: string): boolean {
  for (const m of text.matchAll(FENCE)) if (LANGS.has((m[1] || '').toLowerCase())) return true
  return false
}

const DEFAULT_LOOKUP = 5
const blockKnown = new Map<string, { stamp: string; has: boolean }>()

async function chatHasBlocks(c: ChatChoice): Promise<boolean> {
  try {
    if (c.host) {
      const stamp = String(c.startedAt)
      const known = blockKnown.get(c.sessionId)
      if (known?.stamp === stamp) return known.has
      const entries: any[] = (await cliJson(['agent', 'read', `orca_session_id:${c.orcaId}`, '--limit', '100', '--environment', c.host], 30_000))?.entries ?? []
      const has = entries.some((e) => e?.role === 'assistant' && typeof e.text === 'string' && hasShellBlock(e.text))
      blockKnown.set(c.sessionId, { stamp, has })
      return has
    }
    const known = blockKnown.get(c.sessionId)
    if (known?.has) return true
    const path = await findTranscript(c.sessionId)
    if (!path) return false
    const st = await fs.stat(path)
    const stamp = `${st.size}:${st.mtimeMs}`
    if (known?.stamp === stamp) return known.has
    const has = (await fs.readFile(path, 'utf8')).split('\n').some((l) => {
      if (!l.includes('```')) return false
      try {
        return assistantTexts(JSON.parse(l)).some(hasShellBlock)
      } catch {
        return false
      }
    })
    blockKnown.set(c.sessionId, { stamp, has })
    return has
  } catch {
    return false
  }
}

// Compacting a chat makes it the newest one, so "newest" alone can land on a chat with nothing to run.
async function defaultChat(chats: ChatChoice[]): Promise<ChatChoice | null> {
  if (chats.length > 1) {
    for (const c of chats.slice(0, DEFAULT_LOOKUP)) if (await chatHasBlocks(c)) return c
  }
  return chats[0] ?? null
}

async function readRemoteChat(orca: OrcaWorkerApi, chosen: ChatChoice, chats: ChatChoice[]): Promise<ChatReadResult> {
  const r = await cliJson(['agent', 'read', `orca_session_id:${chosen.orcaId}`, '--limit', '100', '--environment', String(chosen.host)], 30_000)
  const entries: any[] = r?.entries ?? []
  const blocks: ChatBlock[] = []
  const seen = new Map<string, number>()
  let assistantMessages = 0
  entries.forEach((entry, i) => {
    if (!entry || entry.role !== 'assistant' || typeof entry.text !== 'string') return
    assistantMessages++
    let index = 0
    for (const m of entry.text.matchAll(FENCE)) {
      const lang = (m[1] || '').toLowerCase()
      if (LANGS.has(lang)) blocks.push(blockOf(String(chosen.workspaceId ?? ''), m[2], lang, seen))
      void i
      index++
    }
  })
  const last = blocks.slice(-50)
  for (const b of last) b.runs = await readRuns(orca, b.id)
  remoteChoices.set(chosen.sessionId, chosen)
  orca.log(`chat.read remote host=${chosen.hostName} chat=${chosen.orcaId} entries=${entries.length} blocks=${blocks.length}`)
  return {
    ok: true,
    remote: true,
    workspaceId: REMOTE_KEY,
    workspaceName: `${chosen.hostName} ${chosen.workspaceId ?? ''}`.trim(),
    sessionId: chosen.sessionId,
    sessionTitle: chosen.title,
    path: `${chosen.hostName}:${chosen.orcaId}`,
    lines: entries.length,
    badLines: 0,
    assistantMessages,
    blocks: last,
    chats
  }
}

async function pickChat(orca: OrcaWorkerApi): Promise<{
  ctx: { workspaceId?: string; displayName: string } | null
  chats: ChatChoice[]
  chosen: ChatChoice | null
  note: string
}> {
  const rawCtx = await orca.host.call('workspace.readContext')
  const ctx = rawCtx?.workspaceId ? { ...rawCtx, workspaceId: await canonicalWorkspaceId(rawCtx.workspaceId) } : rawCtx
  if (!ctx) {
    let chats: ChatChoice[] = []
    let note = 'no focused workspace; '
    try {
      chats = await remoteChats()
      note += `remote: ${chats.length} chat(s)`
    } catch (e) {
      note += `remote failed: ${e instanceof Error ? e.message : String(e)}`
    }
    const stored = await orca.storage.get(CHOICE_PREFIX + REMOTE_KEY)
    const chosen = chats.find((c) => c.sessionId === stored) ?? (await defaultChat(chats))
    note += ` chosen=${chosen?.sessionId ?? '-'}`
    if (note !== lastChatsNote) {
      orca.log(`pickChat ${note}`)
      lastChatsNote = note
    }
    return { ctx: null, chats, chosen, note }
  }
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
      const remote = (await remoteChats()).filter((c) => c.workspaceId === ctx.workspaceId)
      notes.push(`remote for this workspace: ${remote.length} chat(s)`)
      if (remote.length > 0) {
        const stored = (await orca.storage.get(CHOICE_PREFIX + ctx.workspaceId)) ?? (await orca.storage.get(CHOICE_PREFIX + REMOTE_KEY))
        const chosen = remote.find((c) => c.sessionId === stored) ?? (await defaultChat(remote)) ?? remote[0]
        const note = `ws=${ctx.workspaceId} ${notes.join('; ')} chosen=${chosen.sessionId}`
        if (note !== lastChatsNote) {
          orca.log(`pickChat ${note}`)
          lastChatsNote = note
        }
        return { ctx: null, chats: remote, chosen, note }
      }
    } catch (e) {
      notes.push(`remote failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  const seen = new Set<string>()
  chats = chats.filter((c) => (seen.has(c.sessionId) ? false : (seen.add(c.sessionId), true)))
  chats.sort((a, b) => b.startedAt - a.startedAt)
  const stored = ctx.workspaceId ? await orca.storage.get(CHOICE_PREFIX + ctx.workspaceId) : null
  const chosen = chats.find((c) => c.sessionId === stored) ?? (await defaultChat(chats))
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
  if (!ctx) {
    if (!picked.chosen) return { ok: false, error: `no focused workspace and no chat on paired hosts (${picked.note})`, workspaceId: REMOTE_KEY, chats: [] }
    return readRemoteChat(orca, picked.chosen, picked.chats)
  }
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
  const seenLocal = new Map<string, number>()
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
        if (LANGS.has(lang)) blocks.push(blockOf(String(workspaceId ?? ''), m[2], lang, seenLocal))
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
  remoteChoices.set(session.sessionId, { ...session, host: null, hostName: 'local', workspaceId: workspaceId ?? '' })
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

function rtName(chat: ChatChoice): string {
  return `chat-run-${wsidOf(String(chat.workspaceId ?? ""))}`
}

const CR_JS = `const { execFileSync } = require('child_process')
const ORCA = '/Applications/Orca.app/Contents/Resources/bin/orca'
const LANGS = new Set(['bash', 'sh', 'zsh', 'shell'])
const FENCE = /\`\`\`([A-Za-z0-9_+-]*)[^\\n]*\\n([\\s\\S]*?)\`\`\`/g
function cli(args) {
  const out = JSON.parse(execFileSync(ORCA, [...args, '--json'], { encoding: 'utf8', maxBuffer: 64 << 20 }))
  if (out && out.ok === false) throw new Error((out.error && out.error.message) || 'orca failed')
  return out.result
}
function chat(wt) {
  const all = (cli(['agent', 'list']).agents || []).filter((a) => a.kind === 'chat' && a.agent === 'claude' && a.worktreeId === wt && a.orcaSessionId)
  all.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  if (!all.length) throw new Error('no Claude chat in this workspace')
  if (all.length > 1) for (const c of all.slice(0, 5)) if (blocks(c).length) return c
  return all[0]
}
function blocks(c) {
  const out = []
  for (const e of cli(['agent', 'read', 'orca_session_id:' + c.orcaSessionId, '--limit', '100']).entries || []) {
    if (!e || e.role !== 'assistant' || typeof e.text !== 'string') continue
    for (const m of e.text.matchAll(FENCE)) if (LANGS.has((m[1] || '').toLowerCase())) out.push(m[2].replace(/\\n+$/, ''))
  }
  return out.slice(-50)
}
function pick(list, n) {
  const i = n === 'last' ? list.length : Number(n)
  if (!Number.isInteger(i) || i < 1 || i > list.length) throw new Error('no block ' + n + ' (1..' + list.length + ')')
  return [i, list[i - 1]]
}
try {
  const [cmd, wt, n, rc, secs] = process.argv.slice(2)
  const c = chat(wt)
  const list = blocks(c)
  if (cmd === 'list') {
    process.stdout.write((c.title || c.orcaSessionId) + '\\n')
    list.forEach((t, i) => {
      const lines = t.split('\\n')
      process.stdout.write(String(i + 1).padStart(3) + '  ' + lines[0] + (lines.length > 1 ? '  (+' + (lines.length - 1) + ' lines)' : '') + '\\n')
    })
  } else if (cmd === 'get') {
    process.stdout.write(pick(list, n)[1])
  } else if (cmd === 'notify') {
    const [i, t] = pick(list, n)
    const msg = ['[Chat Run] Block ' + i + ' run from the terminal finished: exit ' + rc + ', ' + secs + ' s.', 'Terminal: chat-run-' + ((/(?:workspace:|folder:)([0-9a-f-]+)$/.exec(wt) || [])[1] || wt.split('::')[0]).slice(0, 8) + ' (this machine)', '', 'Command:', '\`\`\`bash', t, '\`\`\`', '', 'Output: see the terminal.'].join('\\n')
    cli(['agent', 'send', 'orca_session_id:' + c.orcaSessionId, msg])
  }
} catch (e) {
  process.stderr.write('chat-run: ' + (e && e.message ? e.message : String(e)) + '\\n')
  process.exit(1)
}
`

const CR_ZSH = `__cr_js(){ ELECTRON_RUN_AS_NODE=1 /Applications/Orca.app/Contents/MacOS/Orca ~/.orca-chat-run.js "$@"; }
crl(){ __cr_js list "$CR_WT"; }
crr(){ local __t __s __rc; [ -n "$1" ] || { print -u2 'usage: crr N'; return 2; }; __t=$(__cr_js get "$CR_WT" "$1") || return 1; print -r -- "$__t"; __s=$SECONDS; eval "$__t"; __rc=$?; __cr_js notify "$CR_WT" "$1" $__rc $((SECONDS-__s)); return $__rc; }
crrl(){ crr last; }
`

function rtSetup(name: string, worktreeId: string): string[] {
  const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64')
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
  return [
    ` __cr_n=\${__cr_n:-0}; __cr_rc=0; __cr_save(){ __cr_rc=$?; }; __cr_emit(){ __cr_n=$((__cr_n+1)); printf '[chat-run rc=%s n=%s]\\n' "$__cr_rc" "$__cr_n"; };` +
      ' if [ -n "$ZSH_VERSION" ]; then precmd_functions=(__cr_save ${precmd_functions:#__cr_*} __cr_emit); else case "$PROMPT_COMMAND" in *__cr_emit*) ;; *) PROMPT_COMMAND="__cr_save${PROMPT_COMMAND:+; $PROMPT_COMMAND}; __cr_emit" ;; esac; fi',
    ` print -r -- ${q(b64(CR_JS))} | base64 -D > ~/.orca-chat-run.js; print -r -- ${q(b64(CR_ZSH))} | base64 -D > ~/.orca-chat-run.zsh; export CR_WT=${q(worktreeId)}; source ~/.orca-chat-run.zsh; clear`
  ]
}

// The shell hook prints this line after every command. It must stay in the output: Orca 1.4.316 does not
// report a title set by the shell, and `terminal read` drops text the shell erases. Keep it short: phones wrap.
const RT_MARK = /\[chat-run rc=(-?\d+) n=(\d+)\][ \t]*$/gm

function lastMark(text: string): { rc: number; n: number } | null {
  const m = [...text.matchAll(RT_MARK)].pop()
  return m ? { rc: Number(m[1]), n: Number(m[2]) } : null
}

const RT_ID_PREFIX = 'rterm:'
const RT_POLL_MS = 300
const RT_INPUT_MS = 50
const RT_RUN_POLL_MS = 400
const RT_SETTLE_MS = 800
const RT_MAX_MS = 2 * 60 * 60 * 1000
const remoteChoices = new Map<string, ChatChoice>()

class RemoteTerm {
  terminalId: string | null = null
  lines: string[] = []
  private busy = false
  private gen = 0

  readonly name: string

  constructor(private orca: OrcaWorkerApi, readonly key: string, readonly chat: ChatChoice) {
    this.name = rtName(chat)
  }

  private cli(args: string[], timeoutMs = 20_000): Promise<any> {
    return cliJson(this.chat.host ? [...args, '--environment', String(this.chat.host)] : args, timeoutMs)
  }

  private selector(): string {
    const ws = String(this.chat.workspaceId ?? '')
    return ws.startsWith('folder:') ? ws : `id:${ws}`
  }

  private async list(): Promise<{ handle: string; title: string }[]> {
    const r = await this.cli(['terminal', 'list', '--worktree', this.selector()])
    return (r?.terminals ?? []).map((t: any) => ({ handle: String(t.handle ?? t.id ?? ''), title: String(t.title ?? '') }))
  }

  private async show(): Promise<any> {
    const r = await this.cli(['terminal', 'show', '--terminal', String(this.terminalId)])
    return r?.terminal ?? r
  }

  private async waitWritable(ms: number): Promise<boolean> {
    const until = Date.now() + ms
    while (Date.now() < until) {
      try {
        const t = await this.show()
        if (t?.writable === true && t?.connected !== false) return true
      } catch {}
      await sleep(300)
    }
    return false
  }

  // Match the title only: a terminal's preview holds its last output, which may mention this name too.
  private async find(): Promise<string | null> {
    const terms = await this.list()
    const stored = (await this.orca.storage.get(RT_ID_PREFIX + this.key)) as string | null
    const found = (stored ? terms.find((t) => t.handle === stored) : undefined) ?? terms.find((t) => t.title === this.name || t.title.startsWith(`${this.name} `))
    if (found && found.handle !== stored) await this.orca.storage.set(RT_ID_PREFIX + this.key, found.handle)
    return found?.handle ?? null
  }

  async ensure(): Promise<string> {
    if (!this.chat.workspaceId) throw new Error('chat has no workspace id')
    const found = await this.find()
    if (found) {
      this.terminalId = found
      // a terminal created by an older version has no marker hook yet
      if ((await this.mark(2000)) === null) await this.setup()
      return found
    }
    const stored = (await this.orca.storage.get(RT_ID_PREFIX + this.key)) as string | null
    if (stored) this.orca.log(`rterm closed key=${this.key} name=${this.name} old=${stored}; creating a new one`)
    const r = await this.cli(['terminal', 'create', '--worktree', this.selector(), '--title', this.name], 30_000)
    const handle = r?.terminal?.handle ?? r?.handle
    if (!handle) throw new Error('terminal create returned no handle')
    await this.orca.storage.set(RT_ID_PREFIX + this.key, handle)
    this.terminalId = String(handle)
    this.orca.log(`rterm create key=${this.key} name=${this.name} host=${this.chat.hostName} worktree=${this.chat.workspaceId} handle=${handle}`)
    if (!(await this.waitWritable(10_000))) throw new Error(`terminal ${handle} did not become writable within 10 s`)
    await this.setup()
    return this.terminalId
  }

  async restart(): Promise<string> {
    if (this.busy) this.orca.log(`rterm restart key=${this.key} name=${this.name} drops the running block`)
    this.gen++
    this.busy = false
    if (!this.chat.workspaceId) throw new Error('chat has no workspace id')
    const old = await this.find()
    if (old) {
      await this.cli(['terminal', 'close', '--terminal', old, '--tab'], 30_000)
      this.orca.log(`rterm restart key=${this.key} name=${this.name} closed=${old}`)
    }
    this.terminalId = null
    this.lines = []
    await this.orca.storage.set(RT_ID_PREFIX + this.key, null)
    for (let i = 0; i < 15 && (await this.find()); i++) await sleep(200)
    return this.ensure()
  }

  async adopt(): Promise<void> {
    if (this.terminalId || !this.chat.workspaceId) return
    try {
      this.terminalId = await this.find()
    } catch {}
  }

  async mark(limit = 50): Promise<{ rc: number; n: number; exited: boolean } | null> {
    if (!this.terminalId) return null
    try {
      const t = (await this.cli(['terminal', 'read', '--terminal', this.terminalId, '--limit', String(limit)]))?.terminal
      const m = lastMark((t?.tail ?? []).map((l: any) => plain(String(l))).join('\n'))
      const exited = t?.status === 'exited'
      return m || exited ? { rc: m?.rc ?? 0, n: m?.n ?? 0, exited } : null
    } catch {
      return null
    }
  }

  // The short hook line goes first, the long one only after the hook has answered: while the shell is still
  // starting, the macOS tty keeps about 1024 characters of a line and drops the rest with its closing quote.
  private async setup(): Promise<void> {
    let n = 0
    for (const line of rtSetup(this.name, String(this.chat.workspaceId))) {
      await this.cli(['terminal', 'send', '--terminal', String(this.terminalId), '--text', `${line}\r`])
      let m: { rc: number; n: number; exited: boolean } | null = null
      for (let i = 0; i < 40 && !(m && m.n > n); i++) {
        await sleep(400)
        m = await this.mark()
        if (m?.exited) throw new Error('the terminal has exited')
      }
      if (!m || m.n <= n) throw new Error('the shell did not answer the setup; use Restart shell')
      n = m.n
    }
  }

  async read(): Promise<string[]> {
    if (!this.terminalId) return []
    const r = await this.cli(['terminal', 'read', '--terminal', this.terminalId, '--limit', '2000'])
    return (r?.terminal?.tail ?? []).map((l: any) => plain(String(l)))
  }

  async screen(): Promise<string[]> {
    if (!this.terminalId) return []
    const r = await this.cli(['terminal', 'read', '--terminal', this.terminalId, '--screen'])
    return (r?.terminal?.tail ?? []).map((l: any) => String(l))
  }

  private polling = false

  async poll(): Promise<void> {
    if (!this.terminalId || this.polling) return
    this.polling = true
    try {
      const lines = await this.screen()
      if (lines.join('\n') !== this.lines.join('\n')) {
        this.lines = lines
        this.orca.panels.post('rterm.screen', { key: this.key, lines: lines.slice(-500) })
      }
    } catch {
    } finally {
      this.polling = false
    }
  }

  private inBuf = ''
  private inTimer: ReturnType<typeof setTimeout> | null = null
  private inChain: Promise<void> = Promise.resolve()

  input(data: string): void {
    if (!this.terminalId) return
    this.inBuf += data
    if (this.inTimer) return
    this.inTimer = setTimeout(() => {
      this.inTimer = null
      const text = this.inBuf
      this.inBuf = ''
      if (!text) return
      this.inChain = this.inChain
        .then(() => this.cli(['terminal', 'send', '--terminal', String(this.terminalId), '--text', text]))
        .then(() => this.poll())
        .catch((e) => this.orca.log(`rterm input failed key=${this.key}: ${e instanceof Error ? e.message : String(e)}`))
    }, RT_INPUT_MS)
  }

  async run(text: string, onDone: (r: { code: number | null; seconds: number; out: string }) => void): Promise<void> {
    if (this.busy) throw new Error('a block is still running')
    this.busy = true
    const gen = ++this.gen
    try {
      const terminalId = await this.ensure()
      const rd0 = await this.cli(['terminal', 'read', '--terminal', terminalId, '--limit', '1']).catch(() => null)
      const cursor0 = rd0?.terminal?.latestCursor ?? rd0?.terminal?.nextCursor ?? null
      const before = cursor0 === null ? await this.read() : []
      const n0 = (await this.mark(2000))?.n ?? 0
      await this.cli(['terminal', 'send', '--terminal', terminalId, '--text', `\x1b[200~${text}\x1b[201~\r`])
      const startedAt = Date.now()
      void (async () => {
        let lastN = n0
        let lastRc: number | null = null
        let changedAt = 0
        try {
          while (Date.now() - startedAt < RT_MAX_MS) {
            await sleep(RT_RUN_POLL_MS)
            if (gen !== this.gen) return
            const st = await this.mark()
            if (st && st.n > lastN) {
              lastN = st.n
              lastRc = st.rc
              changedAt = Date.now()
            }
            if (st?.exited || (changedAt && Date.now() - changedAt >= RT_SETTLE_MS)) break
          }
          let out = ''
          if (cursor0 !== null) {
            const parts: string[] = []
            let cursor: any = cursor0
            for (let page = 0; page < 20; page++) {
              const rd = await this.cli(['terminal', 'read', '--terminal', terminalId, '--cursor', String(cursor), '--limit', '2000']).catch(() => null)
              const t = rd?.terminal
              if (!t) break
              parts.push(...(t.tail ?? []).map((l: any) => plain(String(l))))
              if (!t.limited || t.nextCursor == null || t.nextCursor === t.latestCursor) break
              cursor = t.nextCursor
            }
            out = parts.join('\n')
          } else {
            const after = await this.read().catch(() => [] as string[])
            let common = 0
            while (common < before.length && common < after.length && before[common] === after[common]) common++
            out = after.slice(common).join('\n')
          }
          onDone({ code: changedAt ? lastRc : null, seconds: ((changedAt || Date.now()) - startedAt) / 1000, out: cleanOut(out.replace(RT_MARK, ''), text) })
        } finally {
          if (gen === this.gen) this.busy = false
        }
      })()
    } catch (e) {
      if (gen === this.gen) this.busy = false
      throw e
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

export default function activate(orca: OrcaWorkerApi): void {
  const remoteTerms = new Map<string, RemoteTerm>()
  let remoteCurrent: string | null = null

  function remoteFor(key: string): RemoteTerm | null {
    let t = remoteTerms.get(key)
    if (!t) {
      const chat = remoteChoices.get(key)
      if (!chat) return null
      t = new RemoteTerm(orca, key, chat)
      remoteTerms.set(key, t)
    }
    return t
  }

  const remotePoll = setInterval(() => {
    if (remoteCurrent) void remoteTerms.get(remoteCurrent)?.poll()
  }, RT_POLL_MS)
  stopRemotePoll = () => clearInterval(remotePoll)

  orca.panels.handle('rterm.restart', async ({ key }) => {
    const t = remoteFor(key)
    if (!t) return { ok: false, error: 'chat not known; re-read the chat' }
    try {
      const handle = await t.restart()
      remoteCurrent = key
      await t.poll()
      return { ok: true, handle, lines: t.lines.slice(-500) }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  })

  orca.panels.handle('rterm.input', async ({ key, data }) => {
    const t = remoteFor(key)
    if (!t) return { ok: false }
    await t.adopt()
    t.input(data)
    return { ok: !!t.terminalId }
  })


  orca.panels.handle('rterm.attach', async ({ key }) => {
    remoteCurrent = key
    const t = remoteFor(key)
    await t?.adopt()
    if (t?.terminalId) await t.poll()
    return { ok: !!t, running: !!t?.terminalId, lines: (t?.lines ?? []).slice(-500) }
  })

  async function runRemote(key: string, id: string, text: string, notify: boolean): Promise<void> {
    const t = remoteFor(key)
    if (!t) throw new Error('remote chat not known; re-read the chat')
    remoteCurrent = key
    await t.run(text, (res) => {
      void (async () => {
        let notified = false
        let error: string | undefined
        if (!notify) {
          error = 'notification off'
        } else {
          try {
            let orcaId = t.chat.orcaId
            if (!t.chat.host) orcaId = (await findOrcaChat(chatInfo.get(key)))?.id
            if (!orcaId) throw new Error(`no Orca chat in workspace ${t.chat.workspaceId ?? '?'}`)
            const env = t.chat.host ? ['--environment', String(t.chat.host)] : []
            await run(ORCA_CLI, ['agent', 'send', `orca_session_id:${orcaId}`, notifyText({ id, text, ...res, terminal: `${t.name} (handle ${t.terminalId}${t.chat.host ? `, environment ${t.chat.hostName}` : ", this machine"})` }), '--json', ...env], 30_000)
            notified = true
          } catch (e) {
            error = e instanceof Error ? e.message : String(e)
          }
        }
        orca.log(`run.finished remote key=${key} id=${id} code=${res.code} seconds=${res.seconds.toFixed(1)} notified=${notified}${error ? ` error=${error}` : ''}`)
        orca.panels.post('run.finished', { key, id, code: res.code, seconds: res.seconds, notified, chat: t.chat.title, error })
      })()
    })
  }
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
  let followRunning: Promise<ChatReadResult | null> | null = null
  let lastResult: ChatReadResult | null = null

  async function followTick(force: boolean): Promise<ChatReadResult | null> {
    if (followBusy) {
      if (!force) return null
      await followRunning?.catch(() => null)
      if (followBusy) return lastResult
    }
    followBusy = true
    followRunning = followTickInner(force)
    try {
      const r = await followRunning
      if (r) lastResult = r
      return r
    } finally {
      followBusy = false
      followRunning = null
    }
  }

  async function followTickInner(force: boolean): Promise<ChatReadResult | null> {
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
      const key = `${wsId}|${session?.sessionId ?? ''}|${session?.host ? session.startedAt : stamp}|${chatsKey}`
      if (!force && key === followKey) return null
      followKey = key
      const result = await readCurrentChat(orca)
      orca.panels.post('chat.update', result)
      return result
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      orca.log(`chat.follow failed: ${message}`)
      return { ok: false, error: message }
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
    return (await followTick(true)) ?? lastResult ?? (await readCurrentChat(orca))
  })

  orca.panels.handle('term.attach', async ({ key, cols, rows, kind }) => {
    const shell = shellFor(key)
    if (!shell.state().running) shell.start(cols, rows, kind, await shellCwd(orca, key))
    return { ...shell.state(), key, backlog: shell.getBacklog() }
  })

  orca.panels.handle('term.input', async ({ key, data }) => ({ ok: shellFor(key).write(data) }))

  orca.panels.handle('term.resize', async ({ key, cols, rows }) => shellFor(key).resize(cols, rows))

  orca.panels.handle('term.run', async ({ key, id, text, notify }) => {
    if (remoteChoices.has(key)) {
      const prevR = await readRuns(orca, id)
      try {
        await runRemote(key, id, text, notify !== false)
      } catch (e) {
        return { ok: false, runs: prevR, error: e instanceof Error ? e.message : String(e) }
      }
      const nowR = Date.now()
      const runsR: RunMark = prevR ? { count: prevR.count + 1, first: prevR.first, last: nowR } : { count: 1, first: nowR, last: nowR }
      await orca.storage.set(SENT_PREFIX + id, runsR)
      orca.panels.post('block.sent', { id, runs: runsR })
      orca.log(`term.run remote key=${key} id=${id} bytes=${text.length} run=${runsR.count}`)
      return { ok: true, runs: runsR }
    }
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

let stopRemotePoll: (() => void) | null = null

export function deactivate(): void {
  stopRemotePoll?.()
  stopFollow?.()
  for (const s of shells.values()) s.stop()
}
