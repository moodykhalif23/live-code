export type LiveCode = {
  loop: string
  doing: string
  path: string
  code: string
  startLine?: number
  cursor?: number
  said: string
  isThought: boolean
  trail: string[]
}

declare module 'claude-code' {
  interface PluginState {
    'live-code': { view: Shaped<LiveCode> }
  }
}
