/** IPC handlers for project settings, JDK / Maven / Tomcat, build and run. */
import { app, ipcMain, dialog, shell, clipboard, BrowserWindow } from 'electron'
import { existsSync, readFileSync } from 'fs'
import { join, basename, dirname, sep } from 'path'
import { publish, history } from './core/events'
import { getProject, setProject, getTools, setTools, type ProjectSettings } from './core/settings'
import { listJdks, downloadJdk, detectProjectJava, pickJdk, inspectJdk } from './tools/jdk'
import { detectBuild, downloadMaven, stopBuild, isBuilding } from './tools/build'
import { buildProject, startRun, stopAll, runGoals, updateDependencies, listGradleTasks, checkCompile } from './actions'
import { getProblems } from './tools/problems'
import { findDefinition } from './tools/navigate'
import * as Dbg from './debug/session'
import * as GL from './tools/gitlab'
import * as G from './tools/git'
import * as S from './tools/search'
import { listTomcats, downloadTomcat, tomcatState, inspectTomcat, findDeployable, keepOnQuit } from './tools/tomcat'
import { ctxOf, runInScope, scopeOf } from './core/windows'
import { syncWatchers } from './core/watcher'
import * as D from './tools/db'
import * as LH from './tools/localhistory'
import { checkEnv } from './tools/setup'

/**
 * Wrap a handler: it runs in the sender window's project scope (so its events reach only that
 * window), and failures become a published event plus a clean error message.
 */
function handle<A extends unknown[], R>(channel: string, fn: (...args: A) => Promise<R>): void {
  ipcMain.handle(channel, async (e, ...args) => {
    return runInScope(scopeOf(ctxOf(e.sender)), async () => {
      try {
        return await fn(...(args as A))
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        publish('error', { channel, message })
        throw new Error(message)
      }
    })
  })
}

async function browseFolder(title: string): Promise<string | null> {
  const win = BrowserWindow.getFocusedWindow()
  const r = await (win
    ? dialog.showOpenDialog(win, { title, properties: ['openDirectory'] })
    : dialog.showOpenDialog({ title, properties: ['openDirectory'] }))
  return r.canceled ? null : r.filePaths[0]
}

/* ---------- events (AI observation log) ---------- */
ipcMain.on('events:emit', (e, type: string, data: Record<string, unknown>, source = 'user') => {
  const ctx = ctxOf(e.sender)
  // a window opened a project: remember it and (re)arrange the file / .git watchers
  if (type === 'project.open' && ctx && typeof data.path === 'string') {
    ctx.project = data.path
    syncWatchers()
    G.syncGitWatchers()
  }
  publish(type, data, source, scopeOf(ctx))
})
ipcMain.handle('events:history', (e, limit?: number, prefix?: string) => history(limit, prefix, ctxOf(e.sender)?.project ?? null))

/* ---------- project ---------- */
handle('project:info', async (path: string, name: string) => {
  const settings = getProject(path, name)
  const [build, detectedJava, jdks] = await Promise.all([detectBuild(path), detectProjectJava(path), listJdks()])
  // First open: choose a JDK that matches the project's Java version.
  if (!settings.jdkHome || !jdks.some((j) => j.home === settings.jdkHome)) {
    settings.jdkHome = pickJdk(jdks, detectedJava)?.home ?? null
    setProject(path, settings)
  }
  const jdk = jdks.find((j) => j.home === settings.jdkHome) ?? null
  const tomcat = settings.run.tomcatHome ? await inspectTomcat(settings.run.tomcatHome) : null
  return { settings, build, detectedJava, jdk, tomcat }
})

handle('project:save', async (path: string, settings: ProjectSettings) => {
  setProject(path, settings)
  publish('project.settings', { path, jdkHome: settings.jdkHome, run: settings.run })
  return true
})

handle('project:deployable', async (path: string) => findDeployable(path))

/* ---------- JDK ---------- */
handle('jdk:list', async () => listJdks())
handle('jdk:download', async (major: number) => downloadJdk(major))
handle('jdk:add', async () => {
  const dir = await browseFolder('JDK 폴더 선택')
  if (!dir) return null
  const info = await inspectJdk(dir)
  if (!info) throw new Error('JDK 폴더가 아닙니다 (bin\\javac.exe 없음)')
  setTools({ extraJdks: [...new Set([...getTools().extraJdks, dir])] })
  return info
})

/* ---------- Maven ---------- */
handle('maven:download', async () => downloadMaven())

/* ---------- Tomcat ---------- */
handle('tomcat:list', async () => listTomcats())
handle('env:check', async () => checkEnv())
handle('tomcat:download', async (major: number) => downloadTomcat(major))
handle('tomcat:add', async () => {
  const dir = await browseFolder('Tomcat 폴더 선택')
  if (!dir) return null
  const info = await inspectTomcat(dir)
  if (!info) throw new Error('Tomcat 폴더가 아닙니다 (bin\\catalina.bat 없음)')
  setTools({ extraTomcats: [...new Set([...getTools().extraTomcats, dir])] })
  return info
})

/* ---------- build & run ---------- */
handle('build:run', async (path: string, name: string) => buildProject(path, name))
handle('build:stop', async (path: string) => stopBuild(path))
handle('build:goals', async (path: string, name: string, goals: string) => runGoals(path, name, goals))
handle('build:updateDeps', async (path: string, name: string) => updateDependencies(path, name))
handle('build:check', async (path: string, name: string) => checkCompile(path, name))
handle('nav:definition', async (project: string, path: string, text: string, offset: number) => findDefinition(project, path, text, offset))
handle('debug:setBreakpoints', async (project: string, list: Dbg.Breakpoint[]) => Dbg.setBreakpoints(project, list))
handle('debug:state', async (project: string) => Dbg.debugState(project))
handle('debug:attach', async (project: string, port: number) => Dbg.attachDebugger(project, port))
handle('debug:detach', async (project: string) => Dbg.detachDebugger(project))
handle('debug:resume', async (project: string) => Dbg.resume(project))
handle('debug:step', async (project: string, depth: 0 | 1 | 2) => Dbg.step(project, depth))
handle('debug:variables', async (project: string, frame: string) => Dbg.variables(project, frame))
handle('debug:children', async (project: string, ref: string) => Dbg.children(project, ref))
handle('debug:threadFrames', async (project: string, thread: string) => Dbg.threadFrames(project, thread))
handle('build:problems', async (path: string) => getProblems(path))
handle('build:gradleTasks', async (path: string, name: string) => listGradleTasks(path, name))
handle('run:start', async (path: string, name: string, debug: boolean) => {
  await startRun(path, name, debug)
  return true
})
handle('run:keepOnQuit', async (path: string) => keepOnQuit(path))
handle('run:stop', async (path: string) => {
  await stopAll(path)
  return true
})
handle('run:state', async (path: string) => ({ tomcat: tomcatState(path), building: isBuilding(path) }))

handle('shell:openExternal', async (url: string) => {
  // web pages only (GitLab MR / token pages, the app on localhost); never file: or other schemes
  if (/^https?:\/\/[^\s]+$/i.test(url)) await shell.openExternal(url)
  return true
})

/* Explorer: select the file in its folder */
handle('shell:reveal', async (path: string) => {
  if (!existsSync(path)) throw new Error(`없는 경로입니다: ${path}`)
  shell.showItemInFolder(path)
  return true
})

/**
 * The compiled .class of a Java / Kotlin source: package line + file name under the build output
 * (Maven target/classes, Gradle build/classes/..., IntelliJ out/production, Eclipse bin).
 * Returns the class file, or its package folder when that exists but the class does not (yet).
 */
handle('fs:classFile', async (src: string): Promise<{ path: string; exact: boolean } | null> => {
  const parts = src.split(/[\\/]/)
  const at = parts.lastIndexOf('src')
  if (at < 0) return null
  const root = parts.slice(0, at).join(sep)
  const text = readFileSync(src, 'utf-8')
  const pkg = text.match(/^\s*package\s+([\w.]+)/m)?.[1] ?? ''
  const name = basename(src).replace(/\.(java|kt)$/i, '')
  const rel = join(...pkg.split('.').filter(Boolean), `${name}.class`)
  const outs = ['target/classes', 'build/classes/java/main', 'build/classes/kotlin/main', 'out/production/classes', 'bin', 'target/test-classes', 'build/classes/java/test'].map((d) => join(root, ...d.split('/')))
  for (const o of outs) if (existsSync(join(o, rel))) return { path: join(o, rel), exact: true }
  for (const o of outs) if (existsSync(join(o, dirname(rel)))) return { path: join(o, dirname(rel)), exact: false }
  return null
})

/* ---------- search ---------- */
handle('search:files', async (p: string, fresh?: boolean) => S.listFiles(p, fresh))
handle('search:find', async (p: string, o: S.FindOptions) => S.findInPath(p, o))
handle('search:replace', async (p: string, o: S.FindOptions, replacement: string, files: string[]) => S.replaceInPath(p, o, replacement, files))

/* ---------- Git ---------- */
handle('git:status', async (p: string) => G.status(p))
handle('git:refs', async (p: string) => G.refs(p))
handle('git:log', async (p: string, limit?: number, scope?: 'all' | 'current', compare?: string | null) => G.log(p, limit, scope, compare ?? null))
handle('git:commit', async (p: string, hash: string) => G.commitDetail(p, hash))
handle('git:commits', async (p: string, hashes: string[]) => G.commitsChanges(p, hashes))
handle('git:fileAt', async (p: string, rev: string, path: string) => G.fileAt(p, rev, path))
/** Copy commit links: rich text (subject as a hyperlink) + plain "[subject](url)" for plain-text editors. */
handle('git:copyCommitLinks', async (p: string, hashes: string[]) => {
  const r = await G.commitLinks(p, hashes)
  const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  clipboard.write({
    html: r.links.map((l) => `<a href="${esc(l.url)}">${esc(l.subject)}</a>`).join('<br>'),
    text: r.links.map((l) => `[${l.subject}](${l.url})`).join('\n')
  })
  return { count: r.links.length, unpushed: r.unpushed.length, url: r.links[0]?.url ?? '' }
})
handle('git:exportZip', async (p: string, files: { path: string; rev: string }[], name: string) => {
  const win = BrowserWindow.getFocusedWindow()
  const opts = { title: '변경 파일 ZIP 저장', defaultPath: join(app.getPath('downloads'), name), filters: [{ name: 'ZIP', extensions: ['zip'] }] }
  const r = await (win ? dialog.showSaveDialog(win, opts) : dialog.showSaveDialog(opts))
  if (r.canceled || !r.filePath) return null
  const out = await G.exportZip(p, files, r.filePath)
  shell.showItemInFolder(r.filePath)
  return { ...out, path: r.filePath }
})
handle('git:diffText', async (p: string, spec: G.DiffSpec, context: number, ignoreWs: boolean) => G.diffText(p, spec, context, ignoreWs))
handle('git:applyHunk', async (p: string, spec: G.DiffSpec, context: number, index: number, header: string, action: 'stage' | 'unstage' | 'discard') =>
  G.applyHunk(p, spec, context, index, header, action)
)
handle('git:stage', async (p: string, paths: string[]) => G.stage(p, paths))
handle('git:unstage', async (p: string, paths: string[]) => G.unstage(p, paths))
handle('git:discard', async (p: string, files: { path: string; untracked: boolean }[]) => G.discard(p, files))
handle('git:doCommit', async (p: string, message: string, amend: boolean) => G.commit(p, message, amend))
handle('git:checkout', async (p: string, target: string) => G.checkout(p, target))
handle('git:createBranch', async (p: string, name: string, start: string | null, co: boolean) => G.createBranch(p, name, start, co))
handle('git:recent', async (p: string) => G.recentBranches(p))
handle('git:renameBranch', async (p: string, from: string, to: string) => G.renameBranch(p, from, to))
// GitLab merge requests: errors go back to the form (no toast)
dbHandle('gitlab:info', async (p: string, branch: string, target: string | null) => GL.mrInfo(p, branch, target))
dbHandle('gitlab:setToken', async (host: string, token: string) => GL.setToken(host, token))
dbHandle('gitlab:forgetToken', async (host: string) => GL.forgetToken(host))
dbHandle('gitlab:users', async (host: string, projectId: number, search: string) => GL.searchUsers(host, projectId, search))
dbHandle('gitlab:createMr', async (p: string, req: GL.MrCreate) => GL.createMr(p, req))
dbHandle('gitlab:list', async (p: string, scope: 'review' | 'assigned' | 'mine' | 'all') => GL.listMrs(p, scope))
dbHandle('gitlab:detail', async (p: string, iid: number) => GL.mrDetail(p, iid))
dbHandle('gitlab:approve', async (p: string, iid: number, on: boolean, sha?: string) => GL.approveMr(p, iid, on, sha))
dbHandle('gitlab:merge', async (p: string, iid: number, o: { squash: boolean; removeSource: boolean; sha?: string }) => GL.mergeMr(p, iid, o))
dbHandle('gitlab:close', async (p: string, iid: number) => GL.closeMr(p, iid))
dbHandle('gitlab:rebase', async (p: string, iid: number) => GL.rebaseMr(p, iid))
dbHandle('gitlab:prepareMerge', async (p: string, source: string, target: string, autoStash?: boolean) => GL.prepareMrMerge(p, source, target, !!autoStash))
dbHandle('gitlab:restoreStash', async (p: string, branch: string, message: string) => GL.restoreMrStash(p, branch, message))
// conflict resolver
dbHandle('git:conflict', async (p: string, path: string) => G.conflictVersions(p, path))
dbHandle('git:resolveConflict', async (p: string, path: string, content: string | null) => G.resolveConflict(p, path, content))
dbHandle('git:finishMerge', async (p: string) => G.finishMerge(p))
dbHandle('git:checkoutSide', async (p: string, path: string, side: 'ours' | 'theirs') => G.checkoutSide(p, path, side))
handle('git:openMr', async (p: string, branch: string, target: string | null) => G.openMergeRequest(p, branch, target))
handle('git:deleteBranch', async (p: string, name: string, force: boolean) => G.deleteBranch(p, name, force))
handle('git:merge', async (p: string, name: string) => G.merge(p, name))
handle('git:abort', async (p: string) => G.abortOperation(p))
handle('git:fetch', async (p: string) => G.fetchAll(p))
handle('git:pull', async (p: string) => G.pull(p))
handle('git:push', async (p: string, force: boolean) => G.push(p, force))
handle('git:stashPush', async (p: string, message: string) => G.stashPush(p, message))
handle('git:stash', async (p: string, action: 'pop' | 'apply' | 'drop', index: number) => G.stashAction(p, action, index))
handle('git:reset', async (p: string, hash: string, mode: 'soft' | 'mixed' | 'hard') => G.resetTo(p, hash, mode))
handle('git:revert', async (p: string, hash: string | string[]) => G.revert(p, hash))
handle('git:cherryPick', async (p: string, hash: string | string[]) => G.cherryPick(p, hash))
handle('git:init', async (p: string) => G.init(p))
dbHandle('git:blame', async (p: string, path: string, contents: string | null) => G.blame(p, path, contents))
dbHandle('git:fileHistory', async (p: string, path: string) => G.fileHistory(p, path))
handle('git:applyLines', async (p: string, spec: G.DiffSpec, context: number, index: number, header: string, picked: number[], action: 'stage' | 'unstage' | 'discard') =>
  G.applyLines(p, spec, context, index, header, picked, action)
)
handle('git:createTag', async (p: string, name: string, target: string, message: string | null) => G.createTag(p, name, target, message))
handle('git:deleteTag', async (p: string, name: string, remote: string | null) => G.deleteTag(p, name, remote))
handle('git:pushTag', async (p: string, name: string | null) => G.pushTag(p, name))

/* ---------- Database ---------- */
/**
 * DB calls answer { value } / { error } instead of throwing: a failed query (syntax error,
 * wrong password) is shown in the result panel, not as an IDE error toast.
 */
function dbHandle<A extends unknown[], R>(channel: string, fn: (...args: A) => Promise<R>): void {
  ipcMain.handle(channel, async (e, ...args) =>
    runInScope(scopeOf(ctxOf(e.sender)), async () => {
      try {
        return { value: await fn(...(args as A)) }
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) }
      }
    })
  )
}
dbHandle('db:list', async () => D.listConnections())
dbHandle('db:save', async (conn: D.DbConn, password: string | null) => D.saveConnection(conn, password))
dbHandle('db:delete', async (id: string) => D.deleteConnection(id))
dbHandle('db:test', async (conn: D.DbConn, password: string | null) => D.testConnection(conn, password))
dbHandle('db:connect', async (id: string, password?: string | null) => D.connect(id, password))
dbHandle('db:disconnect', async (id: string) => D.disconnect(id))
dbHandle('db:schemas', async (id: string) => D.listSchemas(id))
dbHandle('db:objects', async (id: string, schema: string) => D.listObjects(id, schema))
dbHandle('db:columns', async (id: string, schema: string, table: string) => D.listColumns(id, schema, table))
dbHandle('db:query', async (id: string, sql: string, limit?: number, password?: string | null) => D.runQuery(id, sql, { limit, password }))
dbHandle('db:save-changes', async (id: string, statements: D.DbStatement[], password?: string | null) => D.saveChanges(id, statements, password))
dbHandle('db:tx', async (id: string) => D.txState(id))
dbHandle('db:setManual', async (id: string, on: boolean) => D.setManualCommit(id, on))
dbHandle('db:commit', async (id: string) => D.commit(id))
dbHandle('db:pending', async (id: string) => D.pendingStatements(id))
dbHandle('db:rollback', async (id: string) => D.rollback(id))
dbHandle('db:consolesDir', async () => D.consolesDir())
dbHandle('db:consoleFile', async (id: string) => D.consoleFile(id))
dbHandle('db:oracleClient', async () => D.getOracleClient())
dbHandle('db:setOracleClient', async (v: string | null) => D.setOracleClient(v))
dbHandle('db:pickFolder', async (title: string) => browseFolder(title))

/* ---------- local history ---------- */
handle('lh:list', async (path: string) => LH.list(path))
handle('lh:read', async (path: string, id: string) => LH.read(path, id))
handle('lh:listUnder', async (folder: string, since?: number) => LH.listUnder(folder, since ?? 0))
handle('lh:exists', async (path: string) => LH.exists(path))
