/**
 * IntelliJ "Annotate with Git Blame": who changed each line and when, shown next to the line
 * numbers of the editor. Works on the editor's text (unsaved edits included) and follows edits.
 */
import { reactive } from 'vue'
import { store } from './store'
import { docs } from './monaco'
import { toast } from './ide'

export interface BlameCommit {
  hash: string
  author: string
  email: string
  time: number
  summary: string
}
export interface Blame {
  lines: string[]
  commits: Record<string, BlameCommit>
  /** oldest / newest commit time in this file (age colors) */
  min: number
  max: number
}

const NOT_COMMITTED = /^0+$/

export const annotate = reactive({
  /** files with the annotation on → their blame (null while loading) */
  files: {} as Record<string, Blame | null>,
  /** bumped whenever a blame arrives, so editors redraw */
  version: 0
})

export const isAnnotated = (path: string | null): boolean => !!path && path in annotate.files

async function load(path: string): Promise<void> {
  if (!store.project) return
  const doc = docs.get(path)
  try {
    const r = (await window.api.git.blame(store.project.path, path, doc ? doc.model.getValue() : null)) as unknown as Omit<Blame, 'min' | 'max'>
    if (!(path in annotate.files)) return // closed meanwhile
    const times = Object.values(r.commits).filter((c) => !NOT_COMMITTED.test(c.hash)).map((c) => c.time)
    annotate.files[path] = { ...r, min: Math.min(...times, Date.now()), max: Math.max(...times, 0) }
    annotate.version++
  } catch (e) {
    delete annotate.files[path]
    annotate.version++
    toast(`Annotate: ${(e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`, 'error')
  }
}

export function toggleAnnotate(path: string): void {
  if (path in annotate.files) {
    delete annotate.files[path]
    annotate.version++
    return
  }
  annotate.files[path] = null
  void load(path)
}

export function closeAnnotate(path: string): void {
  if (!(path in annotate.files)) return
  delete annotate.files[path]
  annotate.version++
}

/** edits move lines: blame the new text again (short pause while typing) */
const timers = new Map<string, ReturnType<typeof setTimeout>>()
export function annotateEdited(path: string): void {
  if (!(path in annotate.files)) return
  clearTimeout(timers.get(path))
  timers.set(path, setTimeout(() => void load(path), 700))
}

/** saved / committed / switched branch: refresh every open annotation */
export function annotateRefreshAll(): void {
  for (const p of Object.keys(annotate.files)) void load(p)
}

export function commitAt(path: string, line: number): BlameCommit | null {
  const b = annotate.files[path]
  const h = b?.lines[line - 1]
  if (!b || !h || NOT_COMMITTED.test(h)) return null
  return b.commits[h] ?? null
}

/* ---------------- text next to the line numbers ---------------- */

/** display width: Hangul / CJK take two columns in the editor font */
const wide = (ch: string): boolean => /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿＀-｠￠-￦]/.test(ch)
const widthOf = (s: string): number => [...s].reduce((n, c) => n + (wide(c) ? 2 : 1), 0)
function fit(s: string, w: number): string {
  let out = ''
  let n = 0
  for (const c of s) {
    const cw = wide(c) ? 2 : 1
    if (n + cw > w) break
    out += c
    n += cw
  }
  return out + ' '.repeat(w - n)
}
const AUTHOR_W = 8
const DATE_W = 8 // 26.11.30
export const LABEL_W = DATE_W + 1 + AUTHOR_W

function dateText(t: number): string {
  const d = new Date(t)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${p(d.getFullYear() % 100)}.${p(d.getMonth() + 1)}.${p(d.getDate())}`
}

/** "26.11.30 신현우  " for a line (blank for lines not committed yet) */
export function labelAt(path: string, line: number): string {
  const c = commitAt(path, line)
  if (!c) return ' '.repeat(LABEL_W)
  return `${dateText(c.time)} ${fit(c.author, AUTHOR_W)}`
}

/** 0 (oldest) … 4 (newest) for the colored strip */
export function ageClass(path: string, line: number): string | null {
  const b = annotate.files[path]
  const c = commitAt(path, line)
  if (!b || !c) return null
  const span = Math.max(1, b.max - b.min)
  return `blame-age-${Math.min(4, Math.floor(((c.time - b.min) / span) * 5))}`
}

export { widthOf }

/* ---------------- hover card ---------------- */

let tip: HTMLDivElement | null = null
export function showBlameTip(x: number, y: number, c: BlameCommit): void {
  if (!tip) {
    tip = document.createElement('div')
    tip.className = 'blame-tip'
    document.body.appendChild(tip)
  }
  const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  tip.innerHTML =
    `<div class="bt-sum">${esc(c.summary)}</div>` +
    `<div class="bt-meta">${esc(c.author)} &lt;${esc(c.email)}&gt;</div>` +
    `<div class="bt-meta">${new Date(c.time).toLocaleString()} · <code>${c.hash.slice(0, 8)}</code></div>` +
    `<div class="bt-hint">클릭: 이 커밋에서 바뀐 내용 보기 · 우클릭: 메뉴</div>`
  tip.style.display = 'block'
  const r = tip.getBoundingClientRect()
  tip.style.left = Math.min(x + 14, window.innerWidth - r.width - 8) + 'px'
  tip.style.top = Math.min(y + 16, window.innerHeight - r.height - 8) + 'px'
}
export function hideBlameTip(): void {
  if (tip) tip.style.display = 'none'
}

// styles for the strip and the card (global: Monaco decorations live outside Vue's scoped CSS)
const css = document.createElement('style')
css.textContent = `
.blame-age-0, .blame-age-1, .blame-age-2, .blame-age-3, .blame-age-4 { margin-left: 3px; width: 3px !important; border-radius: 2px; }
.blame-age-0 { background: rgba(10,132,255,.18); }
.blame-age-1 { background: rgba(10,132,255,.32); }
.blame-age-2 { background: rgba(10,132,255,.48); }
.blame-age-3 { background: rgba(10,132,255,.66); }
.blame-age-4 { background: rgba(10,132,255,.9); }
.monaco-editor.mixdog-blame .line-numbers { color: var(--text-dim) !important; cursor: pointer !important; white-space: pre; }
.blame-tip { position: fixed; z-index: 9999; display: none; max-width: 460px; padding: 9px 11px; border-radius: 9px;
  background: var(--surface-2, #2c2c2e); color: var(--text, #eee); border: 1px solid var(--border-strong, #444);
  box-shadow: 0 8px 24px rgba(0,0,0,.35); font: 12.5px var(--font-ui, sans-serif); pointer-events: none; }
.blame-tip .bt-sum { font-weight: 600; margin-bottom: 4px; white-space: pre-wrap; }
.blame-tip .bt-meta { color: var(--text-dim, #aaa); font-size: 11.5px; }
.blame-tip .bt-hint { color: var(--text-faint, #888); font-size: 11px; margin-top: 6px; }
`
document.head.appendChild(css)

// commits, checkouts, pulls change who wrote what: redraw open annotations
let gitTimer: ReturnType<typeof setTimeout> | undefined
window.api.events.onStream((ev) => {
  if ((ev as { type: string }).type !== 'git.changed' || !Object.keys(annotate.files).length) return
  clearTimeout(gitTimer)
  gitTimer = setTimeout(annotateRefreshAll, 500)
})
