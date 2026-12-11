/**
 * Development environment check for the first run on a new PC: Git, JDKs, Tomcats and the
 * Claude Code CLI in one place. JDK and Tomcat can then be downloaded from the IDE itself.
 */
import { execFile } from 'child_process'
import { existsSync } from 'fs'
import { join, dirname, delimiter } from 'path'
import { listJdks, type JdkInfo } from './jdk'
import { listTomcats, type TomcatInfo } from './tomcat'
import { findClaude, refreshPath } from '../ai/claude'

export interface EnvCheck {
  git: { version: string; path: string } | null
  jdks: JdkInfo[]
  tomcats: TomcatInfo[]
  claude: string | null
}

const GIT_DIRS = ['C:\\Program Files\\Git\\cmd', 'C:\\Program Files (x86)\\Git\\cmd', join(process.env['LOCALAPPDATA'] ?? '', 'Programs', 'Git', 'cmd')]

function gitVersion(exe: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(exe, ['--version'], { windowsHide: true, timeout: 5000 }, (err, out) => resolve(err ? null : out.trim().replace(/^git version\s*/, '')))
  })
}

async function findGit(): Promise<EnvCheck['git']> {
  for (const dir of (process.env['PATH'] ?? '').split(delimiter)) {
    const exe = dir && join(dir, 'git.exe')
    if (exe && existsSync(exe)) {
      const v = await gitVersion(exe)
      if (v) return { version: v, path: exe }
    }
  }
  // installed but not on PATH (installer option, or PATH not refreshed): use it anyway
  for (const dir of GIT_DIRS) {
    const exe = join(dir, 'git.exe')
    if (!existsSync(exe)) continue
    const v = await gitVersion(exe)
    if (!v) continue
    process.env['PATH'] = `${process.env['PATH'] ?? ''}${delimiter}${dirname(exe)}`
    return { version: v, path: exe }
  }
  return null
}

export async function checkEnv(): Promise<EnvCheck> {
  await refreshPath(0)
  const [git, jdks, tomcats, claude] = await Promise.all([findGit(), listJdks(), listTomcats(), findClaude()])
  return { git, jdks, tomcats, claude }
}
