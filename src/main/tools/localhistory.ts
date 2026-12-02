/**
 * Local history (IntelliJ "Local History"): a copy of a file every time it changes, kept for a
 * week, so edits that were never committed - by the user, Claude or git - can be brought back.
 *
 * Kept light on purpose: nothing stays in memory and nothing scans the project. A version is
 * written only when a file is opened, saved or changed outside the editor (one gzip per change,
 * skipped when the content is the same as the last one). Old versions are pruned in the background.
 *
 * Layout: <userData>/local-history/<key>/path.txt + <ms>_<kind>_<sha8>.gz
 */
import { app } from 'electron'
import { promises as fs, readFileSync, statSync } from 'fs'
import { join, resolve, extname, dirname } from 'path'
import { createHash } from 'crypto'
import { gzip, gunzip } from 'zlib'
import { promisify } from 'util'

const gz = promisify(gzip)
const gunz = promisify(gunzip)

/** base = state when first seen / before a save, save = saved in the editor, ext = changed outside (Claude, git...), restore = brought back from history */
export type HistoryKind = 'base' | 'save' | 'ext' | 'restore'
export interface HistoryVersion {
  id: string
  time: number
  kind: HistoryKind
  size: number
}
export interface ProjectHistoryEntry extends HistoryVersion {
  path: string
}

const KEEP_MS = 7 * 24 * 3600 * 1000
const MAX_TOTAL = 200 * 1024 * 1024
const MAX_FILE = 1024 * 1024
/** a burst bigger than this (checkout, build output...) is not recorded file by file */
const BURST_LIMIT = 40
const BURST_MS = 3000

const IGNORE = /(^|[\\/])(node_modules|target|build|out|dist|\.git|\.idea|\.gradle|\.mixdog|\.svn)([\\/]|$)/i
const BINARY_EXT = new Set(
  '.class .jar .war .ear .zip .gz .7z .rar .png .jpg .jpeg .gif .bmp .ico .webp .pdf .exe .dll .so .bin .woff .woff2 .ttf .otf .eot .mp3 .mp4 .avi .mov .xls .xlsx .doc .docx .ppt .pptx .hwp .db .sqlite .log'.split(' ')
)

const root = (): string => join(app.getPath('userData'), 'local-history')
const norm = (p: string): string => resolve(p)
const keyOf = (p: string): string => createHash('sha1').update(norm(p).toLowerCase()).digest('hex').slice(0, 20)
const dirOf = (p: string): string => join(root(), keyOf(p))

export function tracked(path: string): boolean {
  return !IGNORE.test(path) && !BINARY_EXT.has(extname(path).toLowerCase())
}

function parse(name: string, size: number): HistoryVersion | null {
  const m = /^(\d+)_(base|save|ext|restore)_([0-9a-f]{8})\.gz$/.exec(name)
  return m ? { id: name, time: Number(m[1]), kind: m[2] as HistoryKind, size } : null
}

async function versionsIn(dir: string, withSize = false): Promise<HistoryVersion[]> {
  let names: string[]
  try {
    names = await fs.readdir(dir)
  } catch {
    return []
  }
  const out: HistoryVersion[] = []
  for (const n of names) {
    let size = 0
    if (withSize) size = (await fs.stat(join(dir, n)).catch(() => null))?.size ?? 0
    const v = parse(n, size)
    if (v) out.push(v)
  }
  return out.sort((a, b) => b.time - a.time)
}

/** one write at a time per file (a save and the watcher can race) */
const chains = new Map<string, Promise<unknown>>()
function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (chains.get(key) ?? Promise.resolve()).then(fn, fn)
  chains.set(
    key,
    next.catch(() => undefined).finally(() => {
      if (chains.get(key) === next) chains.delete(key)
    })
  )
  return next
}

/** Keep a version of this content (no-op when it equals the newest version, or the file isn't tracked). */
export function record(path: string, content: string | Buffer, kind: HistoryKind): Promise<void> {
  if (!tracked(path)) return Promise.resolve()
  const buf = typeof content === 'string' ? Buffer.from(content, 'utf-8') : content
  if (buf.length > MAX_FILE || buf.includes(0)) return Promise.resolve()
  const dir = dirOf(path)
  return serial(dir, async () => {
    const sha = createHash('sha1').update(buf).digest('hex').slice(0, 8)
    const last = (await versionsIn(dir))[0]
    if (last && last.id.endsWith(`_${sha}.gz`)) return
    await fs.mkdir(dir, { recursive: true })
    if (!last) await fs.writeFile(join(dir, 'path.txt'), norm(path), 'utf-8')
    // same millisecond as the last one: step past it so the order stays right
    const time = Math.max(Date.now(), (last?.time ?? 0) + 1)
    await fs.writeFile(join(dir, `${time}_${kind}_${sha}.gz`), await gz(buf))
  }).catch(() => undefined)
}

/** Record what is on disk now (before a save overwrites it, or when a file is first opened). */
export async function recordDisk(path: string, kind: HistoryKind): Promise<void> {
  if (!tracked(path)) return
  try {
    const st = await fs.stat(path)
    if (!st.isFile() || st.size > MAX_FILE) return
    await record(path, await fs.readFile(path), kind)
  } catch {
    /* new / deleted / locked file */
  }
}

let burst: number[] = []
/** A file changed outside the editor (watcher). Bursts - checkout, a build - are skipped. */
export function recordExternal(path: string): void {
  if (!tracked(path)) return
  const now = Date.now()
  burst = burst.filter((t) => now - t < BURST_MS)
  burst.push(now)
  if (burst.length > BURST_LIMIT) return
  // read now (sync, small files only) so this version is queued before the editor's reload reads it
  try {
    if (statSync(path).size > MAX_FILE) return
    void record(path, readFileSync(path), 'ext')
  } catch {
    /* deleted / locked */
  }
}

export async function list(path: string): Promise<HistoryVersion[]> {
  return versionsIn(dirOf(path), true)
}

export async function read(path: string, id: string): Promise<string> {
  if (!parse(id, 0)) throw new Error('잘못된 기록 id')
  return (await gunz(await fs.readFile(join(dirOf(path), id)))).toString('utf-8')
}

/** Every version of every file under this folder since `since` (newest first). */
export async function listUnder(folder: string, since = 0, limit = 3000): Promise<ProjectHistoryEntry[]> {
  const pre = norm(folder).toLowerCase().replace(/[\\/]+$/, '') + '\\'
  let dirs: string[]
  try {
    dirs = await fs.readdir(root())
  } catch {
    return []
  }
  const out: ProjectHistoryEntry[] = []
  for (const d of dirs) {
    const dir = join(root(), d)
    const p = await fs.readFile(join(dir, 'path.txt'), 'utf-8').catch(() => null)
    if (!p || !p.toLowerCase().startsWith(pre)) continue
    for (const v of await versionsIn(dir, true)) if (v.time >= since) out.push({ ...v, path: p })
  }
  return out.sort((a, b) => b.time - a.time).slice(0, limit)
}

export async function exists(path: string): Promise<boolean> {
  return fs.stat(path).then(
    (s) => s.isFile(),
    () => false
  )
}

/** Write a version back (creating missing folders for a deleted file). */
export async function ensureDir(path: string): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true })
}

/** Drop versions older than a week, then the oldest ones while the total is over the cap. */
export async function prune(): Promise<void> {
  let dirs: string[]
  try {
    dirs = await fs.readdir(root())
  } catch {
    return
  }
  const cutoff = Date.now() - KEEP_MS
  const all: { file: string; time: number; size: number }[] = []
  for (const d of dirs) {
    const dir = join(root(), d)
    for (const v of await versionsIn(dir, true)) {
      if (v.time < cutoff) await fs.rm(join(dir, v.id), { force: true })
      else all.push({ file: join(dir, v.id), time: v.time, size: v.size })
    }
  }
  let total = all.reduce((s, x) => s + x.size, 0)
  for (const x of all.sort((a, b) => a.time - b.time)) {
    if (total <= MAX_TOTAL) break
    await fs.rm(x.file, { force: true })
    total -= x.size
  }
  // folders with no versions left
  for (const d of dirs) {
    const dir = join(root(), d)
    if (!(await versionsIn(dir)).length) await fs.rm(dir, { recursive: true, force: true })
  }
}

export function startPruning(): void {
  const run = (): void => void prune().catch(() => undefined)
  setTimeout(run, 60_000)
  setInterval(run, 6 * 3600 * 1000).unref()
}
