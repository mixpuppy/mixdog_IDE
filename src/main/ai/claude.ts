/**
 * Runs the user's own Claude Code CLI inside the IDE (in a pseudo-terminal),
 * signed in with their own subscription, and points it at the IDE tools MCP
 * server. Permission modes are Claude Code's own (Shift+Tab cycles them live).
 *
 * The IDE never touches Claude credentials; it only launches the CLI the user
 * installed and logged into, exactly as if they typed `claude` in a terminal.
 */
import { app, ipcMain, type WebContents } from 'electron'
import { existsSync, mkdirSync, writeFileSync } from 'fs'
import { execFile } from 'child_process'
import { join, delimiter } from 'path'
import { homedir } from 'os'
import { spawnTerm, writeTerm, killTerm } from '../core/pty'
import { publish } from '../core/events'
import { listSessions, deleteSession } from './sessions'
import { findAgent, listAgents, agentLaunch, PROVIDERS, type Provider } from './agents'
import { ctxOf, scopeOf, type WinCtx } from '../core/windows'

/** a PATH value from the registry (REG_EXPAND_SZ: %VARS% expanded) */
function regPath(key: string): Promise<string[]> {
  // async: each `reg` run takes ~50 ms and used to block the main process (slow start, frozen IPC)
  return new Promise((resolve) => {
    execFile('reg', ['query', key, '/v', 'Path'], { encoding: 'utf-8', windowsHide: true, timeout: 3000 }, (err, out) => {
      const m = err ? null : /Path\s+REG_(?:EXPAND_)?SZ\s+(.*)/i.exec(out)
      resolve(m ? m[1].trim().split(';').map((d) => d.replace(/%([^%]+)%/g, (all, v: string) => process.env[v] ?? all)).filter(Boolean) : [])
    })
  })
}

/**
 * Programs installed after the IDE started (Claude Code, Node, Git, JDK) are on the PATH in the
 * registry, not in this process's copy: merge the current user + system PATH back in so they are
 * found (and the terminals and Claude started from here see them too) without restarting the IDE.
 */
let pathAt = 0
let pathJob: Promise<void> | null = null
/** at most every few seconds (several lookups in a row share one registry read) */
export function refreshPath(maxAge = 5000): Promise<void> {
  if (process.platform !== 'win32') return Promise.resolve()
  if (pathJob) return pathJob
  if (Date.now() - pathAt < maxAge) return Promise.resolve()
  pathJob = readRegistryPath().finally(() => {
    pathAt = Date.now()
    pathJob = null
  })
  return pathJob
}

async function readRegistryPath(): Promise<void> {
  const [user, system] = await Promise.all([regPath('HKCU\\Environment'), regPath('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment')])
  const now = (process.env['PATH'] ?? '').split(delimiter).filter(Boolean)
  const seen = new Set(now.map((d) => d.toLowerCase()))
  const add = [...user, ...system].filter((d) => {
    const k = d.toLowerCase()
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
  if (add.length) process.env['PATH'] = [...now, ...add].join(delimiter)
}

export async function findClaude(): Promise<string | null> {
  await refreshPath()
  const local = process.env['LOCALAPPDATA'] ?? ''
  const roaming = process.env['APPDATA'] ?? ''
  const candidates = [
    // native installer (irm https://claude.ai/install.ps1 | iex)
    join(homedir(), '.local', 'bin', 'claude.exe'),
    // npm i -g @anthropic-ai/claude-code
    join(roaming, 'npm', 'claude.cmd'),
    join(local, 'Programs', 'claude', 'claude.exe'),
    // winget, scoop, volta, pnpm, nvm-windows
    join(local, 'Microsoft', 'WinGet', 'Links', 'claude.exe'),
    join(homedir(), 'scoop', 'shims', 'claude.exe'),
    join(homedir(), 'scoop', 'shims', 'claude.cmd'),
    join(local, 'Volta', 'bin', 'claude.exe'),
    join(local, 'Volta', 'bin', 'claude.cmd'),
    join(local, 'pnpm', 'claude.cmd'),
    ...(process.env['NVM_SYMLINK'] ? [join(process.env['NVM_SYMLINK'], 'claude.cmd')] : [])
  ]
  for (const dir of (process.env['PATH'] ?? '').split(delimiter)) {
    if (dir) candidates.push(join(dir, 'claude.exe'), join(dir, 'claude.cmd'))
  }
  return candidates.find((p) => p && existsSync(p)) ?? null
}

const SYSTEM_APPEND =
  'You are running inside mixdog IDE, the user\'s own IDE (Java/Spring, JSP, Vue 3, Tomcat). ' +
  'The "mixdog" MCP server shows what the user sees and does: call mcp__mixdog__get_ide_state for the active file, cursor, ' +
  'selection and Tomcat status, and mcp__mixdog__get_recent_events for recent activity, whenever the request refers to ' +
  '"this file", "the error", "what I just did" and similar. Use mcp__mixdog__build_project and mcp__mixdog__run_tomcat ' +
  'to build and run (they use the project JDK and run configuration), and mcp__mixdog__open_file to show the user a location. ' +
  'After editing Java/Kotlin code, run mcp__mixdog__check_compile (compile only, returns compiler errors as path:line:col) ' +
  'and fix what it reports before saying the change is done; mcp__mixdog__get_problems shows the last result without building.'

export interface ClaudeStartOptions {
  /** pty id for this tab, e.g. "claude:<session id>" */
  termId: string
  /** the Claude Code session id: new uuid, or the one to resume */
  sessionId: string
  /** how to open it: new conversation, continue an existing one, or branch a copy of it */
  how: 'new' | 'resume' | 'fork'
  /** for 'fork': the session to copy from */
  fromSessionId?: string
  cwd: string
  cols: number
  rows: number
  permissionMode: 'default' | 'acceptEdits' | 'auto' | 'plan' | 'bypassPermissions'
  /** put "bypass permissions" into the Shift+Tab cycle */
  allowBypass: boolean
  /** which CLI: Claude Code (default), Codex, Antigravity, Gemini CLI */
  provider?: Provider
}

/** MCP config for one window: its token makes the IDE tools act on that window's project. */
async function writeMcpConfig(ctx: WinCtx): Promise<string> {
  // loaded on demand: keeps the MCP SDK out of the main process until Claude is used
  const { ensureMcpServer, mcpConfig } = await import('./mcp-server')
  await ensureMcpServer()
  const dir = join(app.getPath('userData'), 'claude')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `mcp-mixdog-${ctx.id}.json`)
  writeFileSync(file, JSON.stringify(mcpConfig(ctx.mcpToken), null, 2), 'utf-8')
  return file
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Codex / Antigravity / Gemini CLI in the same kind of tab, connected to the same IDE tools. */
async function startOther(o: ClaudeStartOptions, owner: WebContents, ctx: WinCtx, p: Exclude<Provider, 'claude'>): Promise<void> {
  const exe = await findAgent(p)
  const label = PROVIDERS.find((x) => x.id === p)!.label
  if (!exe) throw new Error(`${label} 을(를) 찾을 수 없습니다`)
  const { ensureMcpServer, mcpUrl } = await import('./mcp-server')
  await ensureMcpServer()
  const { args, env } = agentLaunch(p, { how: o.how, permissionMode: o.permissionMode, mcpUrl: mcpUrl(p), token: ctx.mcpToken, ctxId: ctx.id })
  spawnTerm({ id: o.termId, kind: p, file: exe, args, env, cwd: o.cwd, cols: o.cols, rows: o.rows, owner })
  publish('ai.session.start', { provider: p, how: o.how, cwd: o.cwd, permissionMode: o.permissionMode }, `ai:${p}`, scopeOf(ctx))
}

export async function startClaude(o: ClaudeStartOptions, owner: WebContents): Promise<void> {
  const ctx = ctxOf(owner)
  if (!ctx) throw new Error('IDE 창을 찾을 수 없습니다')
  if (o.provider && o.provider !== 'claude') return startOther(o, owner, ctx, o.provider)
  const exe = await findClaude()
  if (!exe) throw new Error('Claude Code 를 찾을 수 없습니다')
  if (!UUID.test(o.sessionId) || (o.fromSessionId && !UUID.test(o.fromSessionId))) throw new Error('잘못된 세션 ID')
  const args = ['--mcp-config', await writeMcpConfig(ctx), '--allowedTools', 'mcp__mixdog', '--append-system-prompt', SYSTEM_APPEND]
  if (o.permissionMode !== 'default') args.push('--permission-mode', o.permissionMode)
  if (o.allowBypass && o.permissionMode !== 'bypassPermissions') args.push('--allow-dangerously-skip-permissions')
  if (o.how === 'new') args.push('--session-id', o.sessionId)
  else if (o.how === 'resume') args.push('--resume', o.sessionId)
  else args.push('--resume', o.fromSessionId!, '--fork-session', '--session-id', o.sessionId)
  spawnTerm({ id: o.termId, kind: 'claude', file: exe, args, cwd: o.cwd, cols: o.cols, rows: o.rows, owner })
  publish('ai.session.start', { sessionId: o.sessionId, how: o.how, from: o.fromSessionId, cwd: o.cwd, permissionMode: o.permissionMode }, 'ai:claude', scopeOf(ctx))
}

ipcMain.handle('ai:agents', (_e, fresh?: boolean) => listAgents(!!fresh))
ipcMain.handle('ai:status', async () => {
  const cliPath = await findClaude()
  return { available: !!cliPath, cliPath }
})
ipcMain.handle('ai:start', async (e, o: ClaudeStartOptions) => {
  await startClaude(o, e.sender)
  return true
})
ipcMain.handle('ai:stop', (e, termId: string) => killTerm(e.sender, termId))
/** Type text into a Claude tab's prompt (e.g. "@src/Foo.java#L10-20 " or "/rename x
"). */
ipcMain.handle('ai:type', (e, termId: string, text: string) => writeTerm(e.sender, termId, text))
ipcMain.handle('ai:sessions', (_e, projectPath: string) => listSessions(projectPath))
ipcMain.handle('ai:deleteSession', (_e, projectPath: string, id: string) => deleteSession(projectPath, id))
