<script setup lang="ts">
/**
 * Local history window: versions on the left, the picked version vs. the file now on the right.
 * File mode lists one file's versions; folder mode lists every change under a folder (project),
 * so a multi-file edit by Claude can be rolled back to a point in time.
 */
import { ref, computed, shallowRef, watch, onMounted, onBeforeUnmount } from 'vue'
import { monaco, currentTheme, languageOf, resetEditorServices } from '../monaco'
import { openFile } from '../store'
import { ui } from '../ui'
import {
  lh,
  closeHistory,
  restoreVersion,
  restoreFolderTo,
  currentText,
  fileName,
  relPath,
  fmtTime,
  dayLabel,
  KIND_LABEL,
  KIND_HINT,
  type HistoryEntry
} from '../localhistory'

const entries = ref<HistoryEntry[]>([])
const sel = ref<HistoryEntry | null>(null)
const filter = ref('')
const loading = ref(false)
const busy = ref(false)
const message = ref('')
const deleted = ref<Record<string, true>>({})
const host = ref<HTMLElement | null>(null)
const editor = shallowRef<monaco.editor.IStandaloneDiffEditor | null>(null)
let models: monaco.editor.ITextModel[] = []
let seq = 0

const title = computed(() => (lh.mode === 'file' ? relPath(lh.target) : `${relPath(lh.target) || '프로젝트 전체'} (최근 7일)`))

const shown = computed(() => {
  const q = filter.value.trim().toLowerCase()
  return q ? entries.value.filter((e) => relPath(e.path).toLowerCase().includes(q)) : entries.value
})

/** rows with a day header before the first entry of each day */
const rows = computed(() => {
  const out: ({ head: string } | { e: HistoryEntry })[] = []
  let day = ''
  for (const e of shown.value) {
    const d = dayLabel(e.time)
    if (d !== day) out.push({ head: (day = d) })
    out.push({ e })
  }
  return out
})

async function load(): Promise<void> {
  loading.value = true
  message.value = ''
  try {
    entries.value =
      lh.mode === 'file'
        ? (await window.api.history.list(lh.target)).map((v) => ({ ...v, path: lh.target }))
        : await window.api.history.listUnder(lh.target)
    if (lh.mode === 'folder') {
      const gone: Record<string, true> = {}
      for (const p of new Set(entries.value.map((e) => e.path))) if (!(await window.api.history.exists(p))) gone[p] = true
      deleted.value = gone
    }
    const keep = sel.value && entries.value.find((e) => e.path === sel.value!.path && e.id === sel.value!.id)
    sel.value = keep ?? entries.value[0] ?? null
    if (!entries.value.length) message.value = lh.mode === 'file' ? '이 파일의 기록이 아직 없습니다. 열거나 저장하면 쌓이기 시작합니다.' : '최근 7일 동안 기록된 변경이 없습니다.'
  } catch (e) {
    message.value = `기록을 읽지 못했습니다: ${e instanceof Error ? e.message : e}`
  } finally {
    loading.value = false
  }
  await showDiff()
}

async function showDiff(): Promise<void> {
  const e = sel.value
  const my = ++seq
  if (!editor.value) return
  if (!e) {
    editor.value.setModel(null)
    models.forEach((m) => m.dispose())
    models = []
    return
  }
  const [old, now] = await Promise.all([window.api.history.read(e.path, e.id), currentText(e.path)])
  if (my !== seq || !editor.value) return
  const lang = languageOf(e.path)
  const prev = models
  models = [monaco.editor.createModel(old, lang), monaco.editor.createModel(now ?? '', lang)]
  editor.value.setModel({ original: models[0], modified: models[1] })
  prev.forEach((m) => m.dispose())
}

async function restoreOne(): Promise<void> {
  if (!sel.value || busy.value) return
  busy.value = true
  try {
    if (await restoreVersion(sel.value)) await load()
  } finally {
    busy.value = false
  }
}

async function restoreAll(): Promise<void> {
  if (!sel.value || busy.value) return
  busy.value = true
  try {
    if (await restoreFolderTo(lh.target, sel.value.time)) await load()
  } finally {
    busy.value = false
  }
}

async function copyVersion(): Promise<void> {
  if (!sel.value) return
  await navigator.clipboard.writeText(await window.api.history.read(sel.value.path, sel.value.id))
}

function nav(dir: 1 | -1): void {
  editor.value?.goToDiff(dir > 0 ? 'next' : 'previous')
}

function onKey(e: KeyboardEvent): void {
  // a confirm sheet on top takes the keys (Esc closes only the sheet)
  if (ui.ask || ui.choice || ui.error) return
  if (e.key === 'Escape') closeHistory()
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
  if ((e.target as HTMLElement)?.tagName === 'INPUT' || (e.target as HTMLElement)?.closest('.monaco-editor')) return
  const list = shown.value
  const i = sel.value ? list.indexOf(sel.value) : -1
  const next = list[Math.max(0, Math.min(list.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))]
  if (next) {
    sel.value = next
    e.preventDefault()
  }
}

onMounted(() => {
  editor.value = monaco.editor.createDiffEditor(host.value!, {
    theme: currentTheme(),
    readOnly: true,
    originalEditable: false,
    automaticLayout: true,
    fontFamily: "'JetBrains Mono', 'D2Coding', Consolas, monospace",
    fontSize: 13,
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    renderSideBySideInlineBreakpoint: 560
  })
  resetEditorServices()
  window.addEventListener('keydown', onKey)
  void load()
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey)
  editor.value?.dispose()
  models.forEach((m) => m.dispose())
  resetEditorServices()
})
watch(sel, () => void showDiff())
watch(() => [lh.mode, lh.target], () => {
  sel.value = null
  void load()
})
</script>

<template>
  <div class="lh-overlay" @mousedown.self="closeHistory">
    <div class="lh">
      <div class="head">
        <b>로컬 히스토리</b>
        <span class="dim path" :title="lh.target">{{ title }}</span>
        <span class="grow" />
        <button class="btn small" :disabled="loading" title="다시 읽기" @click="load">새로 고침</button>
        <button class="btn small" @click="closeHistory">닫기 (Esc)</button>
      </div>
      <div class="body">
        <div class="list">
          <input v-if="lh.mode === 'folder'" v-model="filter" class="filter" placeholder="파일 이름으로 거르기" spellcheck="false" />
          <div class="items">
            <template v-for="(r, i) in rows" :key="i">
              <div v-if="'head' in r" class="day">{{ r.head }}</div>
              <div
                v-else
                class="item"
                :class="{ on: sel === r.e }"
                :title="KIND_HINT[r.e.kind] + (lh.mode === 'folder' ? '\n' + r.e.path : '')"
                @click="sel = r.e"
              >
                <span class="time">{{ fmtTime(r.e.time).split(' ')[1] }}</span>
                <span class="kind" :class="r.e.kind">{{ KIND_LABEL[r.e.kind] }}</span>
                <template v-if="lh.mode === 'folder'">
                  <span class="fname" :class="{ gone: deleted[r.e.path] }">{{ fileName(r.e.path) }}</span>
                  <span v-if="deleted[r.e.path]" class="dim">삭제됨</span>
                </template>
                <span v-else class="dim size">{{ (r.e.size / 1024).toFixed(1) }}KB</span>
              </div>
            </template>
            <div v-if="loading" class="empty dim">불러오는 중…</div>
            <div v-else-if="message" class="empty dim">{{ message }}</div>
          </div>
        </div>
        <div class="main">
          <div class="bar">
            <template v-if="sel">
              <span class="lbl">왼쪽: <b>{{ fmtTime(sel.time) }}</b> ({{ KIND_LABEL[sel.kind] }})</span>
              <span class="lbl">오른쪽: <b>지금 파일</b><template v-if="deleted[sel.path]"> (삭제됨)</template></span>
              <span v-if="lh.mode === 'folder'" class="dim relp" :title="sel.path">{{ relPath(sel.path) }}</span>
            </template>
            <span class="grow" />
            <button class="pill-btn" title="이전 변경" @click="nav(-1)">↑</button>
            <button class="pill-btn" title="다음 변경" @click="nav(1)">↓</button>
          </div>
          <div ref="host" class="ed" />
          <div class="foot">
            <button class="btn" :disabled="!sel" @click="copyVersion">이 버전 복사</button>
            <button v-if="sel && !deleted[sel.path]" class="btn" @click="openFile(sel.path)">에디터에서 열기</button>
            <span class="grow" />
            <button
              v-if="lh.mode === 'folder'"
              class="btn"
              :disabled="!sel || busy"
              title="이 기록 이후에 바뀐 모든 파일을 이 시점의 내용으로 되돌립니다 (Claude 가 여러 파일을 고친 것을 한 번에 취소)"
              @click="restoreAll"
            >
              이 시점으로 모든 파일 되돌리기
            </button>
            <button class="primary-btn" :disabled="!sel || busy" @click="restoreOne">{{ busy ? '처리 중…' : '이 버전으로 되돌리기' }}</button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.lh-overlay {
  position: fixed;
  inset: 0;
  z-index: 240;
  background: rgba(0, 0, 0, 0.35);
  display: flex;
  align-items: center;
  justify-content: center;
}
.lh {
  width: calc(100vw - 48px);
  height: calc(100vh - 48px);
  display: flex;
  flex-direction: column;
  border-radius: 12px;
  overflow: hidden;
  background: var(--surface);
  box-shadow: var(--shadow);
}
.head {
  display: flex;
  align-items: center;
  gap: 10px;
  height: 40px;
  padding: 0 12px 0 16px;
  border-bottom: 1px solid var(--border);
  background: var(--surface-2);
}
.dim {
  color: var(--text-dim);
  font-size: 12px;
}
.path {
  font-family: var(--font-code);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.grow {
  flex: 1;
}
.body {
  flex: 1;
  min-height: 0;
  display: flex;
}
.list {
  width: 300px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  border-right: 1px solid var(--border);
}
.filter {
  margin: 8px;
  padding: 5px 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text);
  font-size: 12.5px;
}
.items {
  flex: 1;
  overflow: auto;
  padding-bottom: 8px;
}
.day {
  padding: 8px 12px 3px;
  font-size: 11px;
  font-weight: 700;
  color: var(--text-dim);
}
.item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 12px;
  font-size: 12.5px;
  cursor: pointer;
  white-space: nowrap;
}
.item:hover {
  background: var(--hover);
}
.item.on {
  background: var(--accent-soft);
}
.time {
  font-family: var(--font-code);
  font-size: 12px;
}
.kind {
  font-size: 11px;
  padding: 0 6px;
  border-radius: 4px;
  background: var(--surface-2);
  color: var(--text-dim);
  flex-shrink: 0;
}
.kind.ext {
  background: color-mix(in srgb, var(--accent) 16%, transparent);
  color: var(--text);
}
.kind.restore {
  background: color-mix(in srgb, var(--green) 18%, transparent);
  color: var(--text);
}
.fname {
  overflow: hidden;
  text-overflow: ellipsis;
}
.fname.gone {
  text-decoration: line-through;
  color: var(--text-dim);
}
.size {
  margin-left: auto;
}
.empty {
  padding: 16px 12px;
  white-space: normal;
}
.main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.bar {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--border);
  font-size: 12.5px;
}
.relp {
  font-family: var(--font-code);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ed {
  flex: 1;
  min-height: 0;
}
.foot {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-top: 1px solid var(--border);
}
</style>
