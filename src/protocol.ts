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
  sessionsSeen?: { sessionId: string; agent: string; workspaceId: string | null; title: string }[]
}

export type ShellKind = 'zsh' | 'bash'

export type TermState = { running: boolean; pid: number | null; exitCode: number | null; kind: ShellKind | null }

declare module 'orca' {
  interface PluginRequests {
    'chat.read': { output: ChatReadResult }
    'chat.follow': { output: ChatReadResult }
    'term.attach': { input: { cols: number; rows: number; kind?: ShellKind }; output: TermState & { backlog: string } }
    'term.input': { input: { data: string }; output: { ok: boolean } }
    'term.run': { input: { id: string; text: string; notify?: boolean }; output: { ok: boolean; runs: RunMark | null; error?: string } }
    'term.restart': { input: { cols: number; rows: number; kind?: ShellKind }; output: TermState }
    'term.resize': { input: { cols: number; rows: number }; output: { ok: boolean; tty?: string; error?: string } }
  }
  interface PluginPanelEvents {
    'term.output': { data: string }
    'term.exit': { code: number | null }
    'block.sent': { id: string; runs: RunMark }
    'chat.update': ChatReadResult
    'run.finished': { id: string; code: number | null; seconds: number; notified: boolean; chat?: string; error?: string }
  }
}
