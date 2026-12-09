export {}

export type ChatBlock = {
  id: string
  uuid: string
  index: number
  lang: string
  text: string
  runs?: RunMark | null
}

export type RunMark = { count: number; first: number; last: number }

export type ChatReadResult = {
  ok: boolean
  remote?: boolean
  error?: string
  workspaceId?: string | null
  workspaceName?: string
  sessionId?: string
  sessionTitle?: string
  path?: string
  bytes?: number
  lines?: number
  badLines?: number
  assistantMessages?: number
  blocks?: ChatBlock[]
  chats?: ChatChoice[]
}

export type ChatChoice = {
  sessionId: string
  title: string
  state: string
  startedAt: number
  host?: string | null
  hostName?: string
  orcaId?: string
  workspaceId?: string
}

export type ShellKind = 'zsh' | 'bash'

export type TermState = { running: boolean; pid: number | null; exitCode: number | null; kind: ShellKind | null }

declare module 'orca' {
  interface PluginRequests {
    'chat.read': { output: ChatReadResult }
    'chat.follow': { output: ChatReadResult }
    'chat.choose': { input: { workspaceId: string; sessionId: string }; output: ChatReadResult }
    'rterm.attach': { input: { key: string }; output: { ok: boolean; running: boolean; lines: string[] } }
    'rterm.input': { input: { key: string; data: string }; output: { ok: boolean } }
    'rterm.restart': { input: { key: string }; output: { ok: boolean; handle?: string; lines?: string[]; error?: string } }
    'term.attach': { input: { key: string; cols: number; rows: number; kind?: ShellKind }; output: TermState & { key: string; backlog: string } }
    'term.input': { input: { key: string; data: string }; output: { ok: boolean } }
    'term.run': { input: { key: string; id: string; text: string; notify?: boolean }; output: { ok: boolean; runs: RunMark | null; error?: string } }
    'term.restart': { input: { key: string; cols: number; rows: number; kind?: ShellKind }; output: TermState & { key: string } }
    'term.resize': { input: { key: string; cols: number; rows: number }; output: { ok: boolean; tty?: string; error?: string } }
  }
  interface PluginPanelEvents {
    'term.output': { key: string; data: string }
    'term.exit': { key: string; code: number | null }
    'block.sent': { id: string; runs: RunMark }
    'chat.update': ChatReadResult
    'rterm.screen': { key: string; lines: string[] }
    'run.finished': { key: string; id: string; code: number | null; seconds: number; notified: boolean; chat?: string; error?: string }
  }
}
