/**
 * AI assistant state: Claude Code sessions shown as tabs in the AI panel.
 *
 * Each tab runs the user's own `claude` CLI in its own pty, bound to a
 * Claude Code session id (new, resumed or forked). Past sessions of the
 * project are listed from Claude Code's own transcripts, including ones
 * started in the Claude app, and can be reopened in a tab.
 */
import { reactive } from 'vue'
import { store } from './store'
import { editorRef } from './monaco'

export type AiMode = 'default' | 'acceptEdits' | 'auto' | 'plan' | 'bypassPermissions'

export const MODES: { id: AiMode; label: string; desc: string }[] = [
  { id: 'default', label: '수동 승인', desc: '파일 수정·명령 실행 전에 매번 확인' },
  { id: 'acceptEdits', label: '편집 자동 수락', desc: '파일 수정은 바로 적용, 명령 실행은 확인' },
  { id: 'auto', label: '자동', desc: 'Claude Code 가 안전하다고 판단한 작업은 바로 실행, 나머지만 확인' },
  { id: 'plan', label: '계획', desc: '코드를 고치지 않고 계획만 세움' },
  { id: 'bypassPermissions', label: '권한 무시', desc: '확인 없이 모든 작업 실행 (주의)' }
]

export interface SessionInfo {
  id: string
  title: string
  titleSource: 'custom' | 'ai' | 'prompt' | 'none'
  updated: number
  created: number | null
  prompts: number
  entrypoint: string
  lastPrompt: string
}

export type Provider = 'claude' | 'codex' | 'agy' | 'gemini'
export interface AgentInfo {
  id: Provider
  label: string
  path: string | null
  install: string
}
/** short tag shown on tabs of agents other than Claude */
export const PROVIDER_TAG: Record<Provider, string> = { claude: '', codex: 'Codex', agy: 'agy', gemini: 'Gemini' }

export interface AiTab {
  /** which CLI runs in this tab */
  provider: Provider
  termId: string
  sessionId: string
  how: 'new' | 'resume' | 'fork'
  fromSessionId?: string
  title: string
  /** project folder the session runs in */
  cwd: string
  /** exit code once the process ended by itself */
  exited: number | null
  /** bump to restart the terminal */
  epoch: number
}

const PREF_KEY = 'mixdog.ai'
function loadPrefs(): { startMode: AiMode; allowBypass: boolean; width: number; provider: Provider } {
  const base = { startMode: 'default' as AiMode, allowBypass: true, width: 560, provider: 'claude' as Provider }
  try {
    return { ...base, ...JSON.parse(localStorage.getItem(PREF_KEY) ?? '{}') }
  } catch {
    return base
  }
}
const prefs = loadPrefs()

export const ai = reactive({
  available: null as null | boolean,
  checking: false,
  /** Claude Code, Codex, Antigravity, Gemini CLI: which are installed */
  agents: [] as AgentInfo[],
  /** the agent "새 세션" starts */
  provider: prefs.provider,
  cliPath: '',
  visible: false,
  width: prefs.width,
  startMode: prefs.startMode,
  allowBypass: prefs.allowBypass,
  tabs: [] as AiTab[],
  active: null as string | null,
  /** session list view instead of the active terminal */
  showList: true,
  /** panel is wide enough to show the session list beside the conversation */
  wide: false,
  sessions: [] as SessionInfo[],
  loadingSessions: false
})

export function savePrefs(): void {
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify({ startMode: ai.startMode, allowBypass: ai.allowBypass, width: ai.width, provider: ai.provider }))
  } catch {
    /* storage unavailable */
  }
}

export async function checkAvailable(manual = false): Promise<void> {
  ai.checking = true
  try {
    const [s, agents] = await Promise.all([window.api.ai.status(), window.api.ai.agents(manual)])
    ai.agents = agents as AgentInfo[]
    ai.cliPath = s.cliPath ?? ''
    const installed = ai.agents.filter((a) => a.path)
    ai.available = installed.length > 0
    // the remembered agent was uninstalled: fall back to one that is there
    if (installed.length && !installed.some((a) => a.id === ai.provider)) ai.provider = installed[0].id
    if (manual) {
      const { toast } = await import('./ide')
      if (installed.length) toast(`찾은 AI: ${installed.map((a) => a.label).join(', ')}`, 'ok')
      else toast('아직 설치된 AI CLI 를 찾지 못했습니다. 설치가 끝났는지 확인하세요.', 'error')
    }
  } finally {
    ai.checking = false
  }
}

export async function refreshSessions(): Promise<void> {
  if (!store.project) {
    ai.sessions = []
    return
  }
  ai.loadingSessions = true
  try {
    ai.sessions = (await window.api.ai.sessions(store.project.path)) as unknown as SessionInfo[]
    // keep tab titles in sync with Claude's own titles (auto title / /rename)
    for (const t of ai.tabs) {
      if (t.provider !== 'claude') continue
      const s = ai.sessions.find((x) => x.id === t.sessionId)
      if (s && s.titleSource !== 'none') t.title = s.title
    }
  } finally {
    ai.loadingSessions = false
  }
}

export const activeTab = (): AiTab | undefined => ai.tabs.find((t) => t.termId === ai.active)

function addTab(tab: Omit<AiTab, 'termId' | 'exited' | 'epoch' | 'cwd' | 'provider'> & { provider?: Provider }): void {
  if (!store.project) return
  savePrefs()
  const provider = tab.provider ?? 'claude'
  const t: AiTab = { ...tab, provider, termId: `${provider}:${tab.sessionId}`, cwd: store.project.path, exited: null, epoch: 0 }
  ai.tabs.push(t)
  ai.active = t.termId
  if (!ai.wide) ai.showList = false
  ai.visible = true
  window.api.events.emit('ai.tab.open', { provider, sessionId: t.sessionId, how: t.how, from: t.fromSessionId ?? null })
}

/** New conversation with the chosen agent (default: the one picked in the panel). */
export function newSession(provider: Provider = ai.provider): void {
  addTab({ provider, sessionId: crypto.randomUUID(), how: 'new', title: '새 세션' })
}

/** Codex / agy / Gemini keep their own history: reopen the most recent conversation of this folder. */
export function continueLatest(provider: Exclude<Provider, 'claude'>): void {
  addTab({ provider, sessionId: crypto.randomUUID(), how: 'resume', title: '최근 대화' })
}

/** Open a past session in a tab (or switch to it if it's already open). */
export function openSession(s: SessionInfo): void {
  const open = ai.tabs.find((t) => t.sessionId === s.id)
  if (open) {
    ai.active = open.termId
    if (!ai.wide) ai.showList = false
    return
  }
  addTab({ sessionId: s.id, how: 'resume', title: s.title })
}

/** Branch a copy of a session: same history, new id - the original stays untouched. */
export function forkSession(s: SessionInfo): void {
  addTab({ sessionId: crypto.randomUUID(), how: 'fork', fromSessionId: s.id, title: `${s.title} (분기)` })
}

export function closeTab(termId: string): void {
  const i = ai.tabs.findIndex((t) => t.termId === termId)
  if (i < 0) return
  window.api.ai.stop(termId)
  ai.tabs.splice(i, 1)
  if (ai.active === termId) {
    ai.active = (ai.tabs[i] ?? ai.tabs[i - 1])?.termId ?? null
    if (!ai.active) ai.showList = true
  }
  setTimeout(refreshSessions, 500)
}

/** Delete a conversation from the list (its transcript goes to the Recycle Bin). */
export async function deleteSession(s: SessionInfo): Promise<void> {
  if (!store.project) return
  const { confirmSheet } = await import('./ui')
  const { toast } = await import('./ide')
  const tab = ai.tabs.find((t) => t.sessionId === s.id)
  const app = s.entrypoint === 'claude-desktop' ? '\nClaude 앱에서 시작한 대화라 Claude 앱 목록에는 이름이 남을 수 있습니다 (열면 내용이 없습니다).' : ''
  const open = tab ? '\n탭에서 열려 있어 탭도 닫습니다.' : ''
  if (!(await confirmSheet('세션 삭제', `'${s.title}' 대화를 삭제합니다.\n대화 기록 파일은 휴지통으로 옮겨지므로 필요하면 되살릴 수 있습니다.${open}${app}`, '삭제', true))) return
  if (tab) {
    closeTab(tab.termId)
    await new Promise((r) => setTimeout(r, 600)) // let the CLI let go of the transcript
  }
  try {
    await window.api.ai.deleteSession(store.project.path, s.id)
    ai.sessions = ai.sessions.filter((x) => x.id !== s.id)
    toast('세션을 삭제했습니다 (휴지통에서 되살릴 수 있습니다)', 'ok')
  } catch (e) {
    toast(`세션을 삭제하지 못했습니다: ${(e as Error).message}`, 'error')
  }
  void refreshSessions()
}

/** After the process exited: start it again on the same session (continues the conversation). */
export function restartTab(t: AiTab): void {
  t.how = 'resume'
  t.fromSessionId = undefined
  t.exited = null
  t.epoch++
}

/** Starts the pty for a tab once its terminal view knows its size. */
export function starter(t: AiTab) {
  return (cols: number, rows: number): Promise<unknown> =>
    window.api.ai.start({
      provider: t.provider,
      termId: t.termId,
      sessionId: t.sessionId,
      how: t.how,
      fromSessionId: t.fromSessionId,
      cwd: t.cwd,
      cols,
      rows,
      permissionMode: ai.startMode,
      allowBypass: ai.allowBypass
    })
}

/** Rename via Claude Code's own /rename, so the Claude app sees the same name. */
export function renameTab(t: AiTab, name: string): void {
  const n = name.replace(/[\r\n]/g, ' ').trim()
  if (!n) return
  t.title = n
  if (t.provider === 'claude' && t.exited === null) window.api.ai.type(t.termId, `/rename ${n}\r`)
}

/** Cycle Claude Code's permission mode in the active tab, exactly like Shift+Tab. */
export function cycleMode(): void {
  if (ai.active) window.api.pty.write(ai.active, '\x1b[Z')
}

/** Mention the active file / selection in the active Claude tab: "@src/Foo.java#L10-20 ". */
export function sendSelectionToClaude(): void {
  if (!store.project || !store.activePath) return
  const tab = activeTab()
  if (!tab || tab.exited !== null) {
    ai.visible = true
    ai.showList = true
    return
  }
  const root = store.project.path
  const rel = store.activePath.startsWith(root) ? store.activePath.slice(root.length + 1) : store.activePath
  const sel = editorRef.current?.getSelection()
  let ref = '@' + rel.replace(/\\/g, '/')
  if (sel && !sel.isEmpty()) {
    ref += sel.startLineNumber === sel.endLineNumber ? `#L${sel.startLineNumber}` : `#L${sel.startLineNumber}-${sel.endLineNumber}`
  }
  ai.visible = true
  if (!ai.wide) ai.showList = false
  window.api.ai.type(tab.termId, ref + ' ')
  window.api.events.emit('ai.mention', { ref, sessionId: tab.sessionId })
}

/** "3분 전", "어제", "11/12" */
export function ago(ms: number): string {
  const d = (Date.now() - ms) / 1000
  if (d < 60) return '방금'
  if (d < 3600) return `${Math.floor(d / 60)}분 전`
  if (d < 86400) return `${Math.floor(d / 3600)}시간 전`
  if (d < 172800) return '어제'
  if (d < 604800) return `${Math.floor(d / 86400)}일 전`
  const t = new Date(ms)
  return `${t.getMonth() + 1}/${t.getDate()}`
}

/** Type a prepared request into the active Claude tab (the user reviews it and presses Enter). */
export function typeToClaude(text: string): boolean {
  const tab = activeTab()
  ai.visible = true
  if (!tab || tab.exited !== null) {
    ai.showList = true
    return false
  }
  if (!ai.wide) ai.showList = false
  window.api.ai.type(tab.termId, text)
  return true
}
