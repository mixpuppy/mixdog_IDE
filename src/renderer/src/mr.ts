/** Merge request form (GitLab) opened from the branch popup / Git view. */
import { reactive } from 'vue'

export interface Parked {
  project: string
  iid: number
  /** the branch the user was on, and the stash holding their unfinished work */
  branch: string
  message: string
}
const PARK_KEY = 'mixdog.mrParked'
function loadParked(): Parked | null {
  try {
    return JSON.parse(localStorage.getItem(PARK_KEY) ?? 'null') as Parked | null
  } catch {
    return null
  }
}

export const mr = reactive({
  /** work stashed to resolve an MR's conflicts (kept across restarts) */
  parked: loadParked(),
  /** open form: source branch and optional target */
  req: null as { branch: string; target: string | null } | null,
  /** the MR tool shows this MR's detail (set after creating one, or from the Git view) */
  focus: null as number | null
})

export function openMergeRequestForm(branch: string, target: string | null = null): void {
  mr.req = { branch, target }
}

/** open the MR tool window on an MR (its approval / merge screen) */
export async function showMergeRequest(iid: number | null = null): Promise<void> {
  const { showTool } = await import('./layout')
  mr.focus = iid
  showTool('mr')
}

export function setParked(p: Parked | null): void {
  mr.parked = p
  try {
    if (p) localStorage.setItem(PARK_KEY, JSON.stringify(p))
    else localStorage.removeItem(PARK_KEY)
  } catch {
    /* ignore */
  }
}

/** back to the branch the user left for the conflict resolution, with their stashed work */
export async function restoreParked(): Promise<void> {
  const p = mr.parked
  if (!p) return
  const { toast } = await import('./ide')
  try {
    const r = await window.api.gitlab.restoreStash(p.project, p.branch, p.message)
    setParked(null)
    toast(r.restored ? `'${p.branch}' 로 돌아와 작업 중이던 변경을 꺼냈습니다` : `'${p.branch}' 로 돌아왔습니다 (보관한 스태시는 이미 없습니다)`, 'ok')
  } catch (e) {
    toast((e as Error).message, 'error')
  }
  const { refresh } = await import('./git')
  void refresh()
}

/**
 * The MR's conflicts are resolved and pushed: say what comes next (the merge into the target
 * still has to be done in the MR) and show the MR, whose status GitLab now recomputes.
 */
export async function mrResolved(iid: number, source: string, target: string): Promise<void> {
  const { confirmSheet } = await import('./ui')
  const back = mr.parked && mr.parked.iid === iid ? `\n\n충돌 해결 전에 '${mr.parked.branch}' 에서 하던 작업은 스태시에 보관돼 있습니다. MR 창의 '원래 브랜치로 돌아가 꺼내기' 로 되돌릴 수 있습니다.` : ''
  await confirmSheet(
    `MR !${iid} 충돌 해결 완료`,
    `'${target}' 의 최신 내용을 '${source}' 에 병합해 Push 했습니다. 아직 '${target}' 에는 들어가지 않았습니다.\n\nMR 창에서 상태가 '병합 가능' 으로 바뀌면 '병합' 을 눌러 '${target}' 에 넣으세요.${back}`,
    'MR 보기'
  )
  await showMergeRequest(iid)
}

export function closeMergeRequest(): void {
  mr.req = null
}
