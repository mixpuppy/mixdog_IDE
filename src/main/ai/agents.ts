/**
 * Other coding agents besides Claude Code, run the same way in the AI panel: OpenAI Codex CLI,
 * Google Antigravity CLI (agy) and Gemini CLI. Each is the user's own CLI with its own login;
 * the IDE only launches it in a terminal and points it at the same "mixdog" IDE tools MCP server.
 *
 * How each one gets the MCP server:
 *  - codex : `-c mcp_servers.mixdog.*` overrides for this run only, token from an env variable
 *  - gemini: a settings file passed through GEMINI_CLI_SYSTEM_SETTINGS_PATH for this run only
 *  - agy   : has no per-run option, so a "mixdog" entry is kept in ~/.gemini/config/mcp_config.json
 *            (updated when a session starts, removed when the IDE quits; other entries untouched)
 */
import { app } from 'electron'
import { execFile } from 'child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join, delimiter } from 'path'
import { homedir } from 'os'
import { refreshPath, findClaude } from './claude'

export type Provider = 'claude' | 'codex' | 'agy' | 'gemini'
export type PermissionMode = 'default' | 'acceptEdits' | 'auto' | 'plan' | 'bypassPermissions'

export const PROVIDERS: { id: Provider; label: string; install: string }[] = [
  { id: 'claude', label: 'Claude Code', install: 'irm https://claude.ai/install.ps1 | iex' },
  { id: 'codex', label: 'Codex', install: 'npm i -g @openai/codex' },
  { id: 'agy', label: 'Antigravity', install: 'Antigravity 앱 설치 후 agy install' },
  { id: 'gemini', label: 'Gemini CLI', install: 'npm i -g @google/gemini-cli' }
]

function onPath(names: string[]): string | null {
  for (const dir of (process.env['PATH'] ?? '').split(delimiter)) {
    if (!dir) continue
    for (const n of names) {
      const p = join(dir, n)
      if (existsSync(p)) return p
    }
  }
  return null
}

/** Codex desktop app (Microsoft Store) ships the CLI inside its package folder. */
// Asking PowerShell takes about a second, so the answer is kept (in userData) and only asked
// again when the remembered file is gone (the app was updated or removed) or on "다시 확인".
const CODEX_CACHE = (): string => join(app.getPath('userData'), 'codex-app-path.txt')
let codexJob: Promise<string | null> | null = null
function codexFromApp(): Promise<string | null> {
  try {
    const known = readFileSync(CODEX_CACHE(), 'utf-8').trim()
    if (known === '-') return Promise.resolve(null)
    if (known && existsSync(known)) return Promise.resolve(known)
  } catch {
    /* not asked yet */
  }
  codexJob ??= new Promise<string | null>((resolve) => {
    execFile('powershell', ['-NoProfile', '-Command', '(Get-AppxPackage -Name OpenAI.Codex).InstallLocation'], { encoding: 'utf-8', windowsHide: true, timeout: 8000 }, (err, out) => {
      const loc = err ? '' : out.trim().split(/\r?\n/)[0]
      const exe = loc ? join(loc, 'app', 'resources', 'codex.exe') : ''
      const found = exe && existsSync(exe) ? exe : null
      try {
        writeFileSync(CODEX_CACHE(), found ?? '-', 'utf-8')
      } catch {
        /* ignore */
      }
      resolve(found)
    })
  }).finally(() => (codexJob = null))
  return codexJob
}
/** ask PowerShell again next time (the Codex app may have been installed since) */
function forgetCodexApp(): void {
  try {
    writeFileSync(CODEX_CACHE(), '', 'utf-8')
  } catch {
    /* ignore */
  }
}

export async function findAgent(p: Provider): Promise<string | null> {
  await refreshPath()
  const local = process.env['LOCALAPPDATA'] ?? ''
  const roaming = process.env['APPDATA'] ?? ''
  const first = (list: string[]): string | null => list.find((f) => existsSync(f)) ?? null
  switch (p) {
    case 'claude':
      return findClaude()
    case 'codex':
      return onPath(['codex.cmd', 'codex.exe']) ?? first([join(roaming, 'npm', 'codex.cmd')]) ?? (await codexFromApp())
    case 'agy':
      return onPath(['agy.exe']) ?? first([join(local, 'agy', 'bin', 'agy.exe')])
    case 'gemini':
      return onPath(['gemini.cmd', 'gemini.exe']) ?? first([join(roaming, 'npm', 'gemini.cmd')])
  }
}

export async function listAgents(fresh = false): Promise<{ id: Provider; label: string; path: string | null; install: string }[]> {
  if (fresh) forgetCodexApp()
  return Promise.all(PROVIDERS.map(async (p) => ({ ...p, path: await findAgent(p.id) })))
}

/* ---- agy: the shared MCP config file ---- */
const AGY_MCP = join(homedir(), '.gemini', 'config', 'mcp_config.json')
let agyTouched = false

function readAgyConfig(): { mcpServers?: Record<string, unknown> } & Record<string, unknown> {
  try {
    const text = readFileSync(AGY_MCP, 'utf-8').trim()
    return text ? JSON.parse(text) : {}
  } catch {
    return {}
  }
}

function setAgyMcp(url: string | null, token?: string): void {
  const cfg = readAgyConfig()
  const servers = { ...(cfg.mcpServers ?? {}) }
  if (url) servers['mixdog'] = { disabled: false, serverUrl: url, headers: { Authorization: `Bearer ${token}` } }
  else if (!('mixdog' in servers)) return
  else delete servers['mixdog']
  mkdirSync(join(homedir(), '.gemini', 'config'), { recursive: true })
  writeFileSync(AGY_MCP, JSON.stringify({ ...cfg, mcpServers: servers }, null, 2), 'utf-8')
}

app.on('before-quit', () => {
  if (!agyTouched) return
  try {
    setAgyMcp(null) // the token is useless once the IDE is gone
  } catch {
    /* ignore */
  }
})

/** Command line + environment to start an agent other than Claude Code. */
export function agentLaunch(
  p: Exclude<Provider, 'claude'>,
  o: { how: 'new' | 'resume' | 'fork'; permissionMode: PermissionMode; mcpUrl: string; token: string; ctxId: number }
): { args: string[]; env: Record<string, string> } {
  const env: Record<string, string> = { MIXDOG_MCP_TOKEN: o.token }
  const args: string[] = []
  const m = o.permissionMode
  if (p === 'codex') {
    args.push('-c', `mcp_servers.mixdog.url="${o.mcpUrl}"`, '-c', 'mcp_servers.mixdog.bearer_token_env_var="MIXDOG_MCP_TOKEN"')
    if (m === 'acceptEdits' || m === 'auto') args.push('--full-auto')
    else if (m === 'bypassPermissions') args.push('--dangerously-bypass-approvals-and-sandbox')
    if (o.how !== 'new') args.push('resume', '--last')
  } else if (p === 'agy') {
    setAgyMcp(o.mcpUrl, o.token)
    agyTouched = true
    if (m === 'acceptEdits') args.push('--mode', 'accept-edits')
    else if (m === 'auto') args.push('--mode', 'auto')
    else if (m === 'plan') args.push('--mode', 'plan')
    else if (m === 'bypassPermissions') args.push('--dangerously-skip-permissions')
    if (o.how !== 'new') args.push('--continue')
  } else {
    const dir = join(app.getPath('userData'), 'gemini')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `settings-${o.ctxId}.json`)
    writeFileSync(file, JSON.stringify({ mcpServers: { mixdog: { httpUrl: o.mcpUrl, headers: { Authorization: `Bearer ${o.token}` }, trust: true } } }, null, 2), 'utf-8')
    env['GEMINI_CLI_SYSTEM_SETTINGS_PATH'] = file
    if (m === 'acceptEdits') args.push('--approval-mode', 'auto_edit')
    else if (m === 'auto' || m === 'bypassPermissions') args.push('--yolo')
    if (o.how !== 'new') args.push('--resume', 'latest')
  }
  return { args, env }
}
