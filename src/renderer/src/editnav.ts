/**
 * Small editor conveniences (IntelliJ behaviour):
 *  - Back / Forward (Ctrl+Alt+← / →, mouse back / forward buttons): places the caret jumped from
 *  - Reopen closed tab (Ctrl+Shift+T): with its caret and scroll position
 *  - Auto save: unsaved files are written when the IDE window loses focus or the editor switches
 *    to another file (on by default, can be turned off in the shortcut guide)
 */
import { reactive, watch, nextTick } from 'vue'
import type * as monacoNs from 'monaco-editor'
import { store, openFile, tabsOf, tabHooks } from './store'
import { docs, editorRef } from './monaco'

interface Place {
  path: string
  line: number
  col: number
}

const MAX = 60
/** a caret move of more lines than this (or into another file) is a "jump" worth going back to */
const JUMP = 10

export const nav = reactive({
  back: [] as Place[],
  forward: [] as Place[]
})
let here: Place | null = null
let moving = false

const same = (a: Place | null | undefined, b: Place | null | undefined): boolean => !!a && !!b && a.path === b.path && Math.abs(a.line - b.line) <= JUMP

/** The focused editor's caret moved (CodeEditor calls this). */
export function trackCaret(path: string, line: number, col: number): void {
  const next = { path, line, col }
  if (moving) {
    here = next
    return
  }
  if (here && !same(here, next)) {
    if (!same(nav.back[nav.back.length - 1], here)) nav.back.push(here)
    if (nav.back.length > MAX) nav.back.shift()
    nav.forward = []
  }
  here = next
}

async function goTo(p: Place): Promise<void> {
  moving = true
  try {
    await openFile(p.path)
    await nextTick()
    await new Promise((r) => setTimeout(r, 30))
    const ed = editorRef.current
    if (ed) {
      ed.setPosition({ lineNumber: p.line, column: p.col })
      ed.revealPositionInCenterIfOutsideViewport({ lineNumber: p.line, column: p.col })
      ed.focus()
    }
    here = p
  } finally {
    setTimeout(() => (moving = false), 50)
  }
}

async function step(from: Place[], to: Place[]): Promise<void> {
  // skip places whose file is gone
  while (from.length) {
    const p = from.pop()!
    if (here) to.push(here)
    try {
      await goTo(p)
      return
    } catch {
      to.pop()
    }
  }
}

export const goBack = (): Promise<void> => step(nav.back, nav.forward)
export const goForward = (): Promise<void> => step(nav.forward, nav.back)

/* ---- reopen closed tab ---- */
interface Closed {
  path: string
  group: number
  view: monacoNs.editor.ICodeEditorViewState | null
}
const closed: Closed[] = []

/** A tab is about to be closed (store.closeTab calls this before the document goes away). */
export function noteClosed(path: string, group: number): void {
  const ed = editorRef.current
  const view = ed && ed.getModel() === docs.get(path)?.model ? ed.saveViewState() : (docs.get(path)?.viewState ?? null)
  const i = closed.findIndex((c) => c.path === path)
  if (i >= 0) closed.splice(i, 1)
  closed.push({ path, group, view })
  if (closed.length > 30) closed.shift()
}

tabHooks.beforeClose = noteClosed

export async function reopenClosed(): Promise<void> {
  while (closed.length) {
    const c = closed.pop()!
    if (tabsOf(c.path).length) continue // open again already
    const g = Math.min(c.group, store.groups.length - 1)
    await openFile(c.path, g)
    if (!tabsOf(c.path).length) continue // file gone: try the one before
    await nextTick()
    await new Promise((r) => setTimeout(r, 30))
    if (c.view && editorRef.current?.getModel() === docs.get(c.path)?.model) editorRef.current.restoreViewState(c.view)
    editorRef.current?.focus()
    return
  }
  const { toast } = await import('./ide')
  toast('다시 열 탭이 없습니다', 'info')
}

/* ---- auto save ---- */
const AUTO_KEY = 'mixdog.autoSave'
export const autoSave = reactive({
  on: (() => {
    try {
      return localStorage.getItem(AUTO_KEY) !== '0'
    } catch {
      return true
    }
  })()
})

export function setAutoSave(on: boolean): void {
  autoSave.on = on
  try {
    localStorage.setItem(AUTO_KEY, on ? '1' : '0')
  } catch {
    /* storage unavailable */
  }
}

export async function saveFile(path: string): Promise<void> {
  const doc = docs.get(path)
  if (!doc || doc.model.getAlternativeVersionId() === doc.savedVersion) return
  const version = doc.model.getAlternativeVersionId()
  await window.api.fs.writeFile(path, doc.model.getValue())
  doc.savedVersion = version
  const dirty = doc.model.getAlternativeVersionId() !== version // typed again while saving
  for (const t of tabsOf(path)) t.dirty = dirty
}

let saving = false
export async function saveAllDirty(): Promise<void> {
  if (!autoSave.on || saving) return
  saving = true
  try {
    const paths = [...new Set(store.groups.flatMap((g) => g.tabs.filter((t) => t.dirty).map((t) => t.path)))]
    for (const p of paths) await saveFile(p).catch(() => undefined)
  } finally {
    saving = false
  }
}

window.addEventListener('blur', () => void saveAllDirty())
watch(
  () => store.activePath,
  (_now, before) => {
    if (autoSave.on && before && tabsOf(before).some((t) => t.dirty)) void saveFile(before).catch(() => undefined)
  }
)
// mouse back / forward buttons
window.addEventListener('mouseup', (e) => {
  if (e.button !== 3 && e.button !== 4) return
  e.preventDefault()
  void (e.button === 3 ? goBack() : goForward())
})
