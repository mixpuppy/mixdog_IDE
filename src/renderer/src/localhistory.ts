/** Local history window state (IntelliJ "Local History > Show History"). Storage is in main/tools/localhistory.ts. */
import { reactive } from 'vue'
import { store, applyRestored } from './store'
import { docs } from './monaco'
import { confirmSheet } from './ui'
import { toast } from './ide'

export type HistoryKind = 'base' | 'save' | 'ext' | 'restore'
export interface HistoryEntry {
  path: string
  id: string
  time: number
  kind: HistoryKind
  size: number
}

export const KIND_LABEL: Record<HistoryKind, string> = {
  base: '처음 상태',
  save: '저장',
  ext: '외부 변경',
  restore: '되돌림'
}
export const KIND_HINT: Record<HistoryKind, string> = {
  base: '파일을 열었을 때 / 저장하기 직전의 내용',
  save: '에디터에서 저장한 내용',
  ext: 'Claude·Git·빌드 등 에디터 밖에서 바뀐 내용',
  restore: '로컬 히스토리에서 되돌린 내용'
}

export const lh = reactive({
  open: false,
  /** file = one file's versions, folder = every file under a folder (project) */
  mode: 'file' as 'file' | 'folder',
  target: ''
})

export function showFileHistory(path: string): void {
  lh.mode = 'file'
  lh.target = path
  lh.open = true
}

export function showFolderHistory(folder = store.project?.path ?? ''): void {
  if (!folder) return toast('열린 프로젝트가 없습니다', 'error')
  lh.mode = 'folder'
  lh.target = folder
  lh.open = true
}

export function closeHistory(): void {
  lh.open = false
}

export const fileName = (p: string): string => p.split(/[\\/]/).pop() ?? p

export function relPath(p: string): string {
  const root = store.project?.path
  return root && p.toLowerCase().startsWith(root.toLowerCase()) ? p.slice(root.length).replace(/^[\\/]/, '') : p
}

export async function currentText(path: string): Promise<string | null> {
  if (!(await window.api.history.exists(path))) return null
  try {
    return await window.api.fs.readFile(path)
  } catch {
    return null
  }
}

/** Write one version back to disk and into an open tab. */
async function writeBack(path: string, text: string): Promise<void> {
  await window.api.fs.writeFile(path, text, 'restore')
  applyRestored(path, text)
}

const unsaved = (path: string): boolean => {
  const d = docs.get(path)
  return !!d && d.model.getAlternativeVersionId() !== d.savedVersion
}

export async function restoreVersion(e: HistoryEntry): Promise<boolean> {
  const text = await window.api.history.read(e.path, e.id)
  const msg = unsaved(e.path)
    ? `${fileName(e.path)} 에 저장하지 않은 편집이 있습니다. 되돌리면 그 편집은 버려집니다.\n(지금 디스크의 내용은 로컬 히스토리에 남습니다)`
    : `${fileName(e.path)} 를 ${fmtTime(e.time)} 의 내용으로 되돌립니다.\n지금 내용은 로컬 히스토리에 남으니 다시 되돌릴 수 있습니다.`
  if (!(await confirmSheet('이 버전으로 되돌리기', msg, '되돌리기', unsaved(e.path)))) return false
  await writeBack(e.path, text)
  toast(`${fileName(e.path)} 를 되돌렸습니다`, 'ok')
  return true
}

/**
 * Bring every file under the folder back to how it was right after `at`: for each file changed
 * later, the newest version at or before `at`. Files first seen after `at` are left alone.
 */
export async function restoreFolderTo(folder: string, at: number): Promise<boolean> {
  const all = await window.api.history.listUnder(folder)
  const byPath = new Map<string, HistoryEntry[]>()
  for (const e of all) (byPath.get(e.path) ?? byPath.set(e.path, []).get(e.path)!).push(e)
  const plan: { path: string; text: string }[] = []
  const unknown: string[] = []
  for (const [path, vs] of byPath) {
    if (!vs.some((v) => v.time > at)) continue
    const target = vs.find((v) => v.time <= at) // newest first
    if (!target) {
      unknown.push(path)
      continue
    }
    const text = await window.api.history.read(path, target.id)
    if ((await currentText(path)) !== text) plan.push({ path, text })
  }
  if (!plan.length) {
    toast(unknown.length ? `되돌릴 파일이 없습니다 (그 시점 기록이 없는 파일 ${unknown.length}개)` : '그 시점 이후 바뀐 파일이 없습니다')
    return false
  }
  const NL = String.fromCharCode(10)
  const list = plan.slice(0, 15).map((p) => '· ' + relPath(p.path)).join(NL) + (plan.length > 15 ? `${NL}… 외 ${plan.length - 15}개` : '')
  const dirty = plan.filter((p) => unsaved(p.path)).length
  const msg =
    `${fmtTime(at)} 시점으로 파일 ${plan.length}개를 되돌립니다.${NL}${NL}${list}` +
    (unknown.length ? `${NL}${NL}그 시점 기록이 없는 파일 ${unknown.length}개는 그대로 둡니다 (그 뒤에 처음 열렸거나 새로 생긴 파일).` : '') +
    (dirty ? `${NL}${NL}저장하지 않은 편집이 있는 파일 ${dirty}개는 그 편집이 버려집니다.` : '') +
    `${NL}${NL}지금 내용은 로컬 히스토리에 남으니 다시 되돌릴 수 있습니다.`
  if (!(await confirmSheet('이 시점으로 되돌리기', msg, `${plan.length}개 되돌리기`, true))) return false
  let failed = 0
  for (const p of plan) {
    try {
      await writeBack(p.path, p.text)
    } catch {
      failed++
    }
  }
  toast(failed ? `${plan.length - failed}개 되돌림, ${failed}개 실패` : `파일 ${plan.length}개를 되돌렸습니다`, failed ? 'error' : 'ok')
  return true
}

export function fmtTime(t: number): string {
  const d = new Date(t)
  const pad = (n: number): string => String(n).padStart(2, '0')
  const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  const today = new Date()
  if (d.toDateString() === today.toDateString()) return `오늘 ${hms}`
  const y = new Date(today.getTime() - 86400000)
  if (d.toDateString() === y.toDateString()) return `어제 ${hms}`
  return `${d.getMonth() + 1}/${d.getDate()} ${hms}`
}

export function dayLabel(t: number): string {
  const s = fmtTime(t)
  return s.split(' ')[0]
}
