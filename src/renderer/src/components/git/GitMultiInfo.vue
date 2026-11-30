<script setup lang="ts">
/** Right panel when several commits are picked (Ctrl / Shift click): their changes together, like IntelliJ. */
import { computed } from 'vue'
import GitFileList from './GitFileList.vue'
import { git, select, openCombinedDiff, type FileChange, type RangeFile } from '../../git'

const c = computed(() => git.combined)
const open = (f: FileChange): void => openCombinedDiff(f as RangeFile)
const day = (t: number): string => new Date(t).toLocaleDateString()
</script>

<template>
  <div class="info">
    <div class="meta">
      <div class="subject">커밋 {{ git.multi.length }}개 선택</div>
      <div class="hint">Ctrl+클릭: 커밋 추가·빼기 · Shift+클릭: 범위 선택 · 그냥 클릭: 하나만 보기</div>
      <div v-if="c" class="commits">
        <div v-for="x in c.commits" :key="x.hash" class="cm" :title="`${x.hash}\n클릭: 이 커밋만 보기`" @click="select(x.hash)">
          <span class="mono">{{ x.hash.slice(0, 7) }}</span>
          <span class="s">{{ x.subject }}</span>
          <span class="dim">{{ x.author }} · {{ day(x.time) }}</span>
        </div>
      </div>
    </div>
    <div class="files">
      <div class="sec-head">
        변경된 파일 {{ c?.files.length ?? '' }}
        <span class="dim"> · 처음 바뀌기 전 → 마지막으로 바뀐 뒤</span>
      </div>
      <div v-if="!c" class="loading">불러오는 중…</div>
      <div v-else class="scroll">
        <GitFileList :files="c.files" letter="x" :active-path="git.diff?.path" @open="open" @menu="() => {}" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.info {
  height: 100%;
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.meta {
  flex-shrink: 0;
  max-height: 45%;
  overflow: auto;
  padding: 12px 14px 8px;
  border-bottom: 1px solid var(--border);
}
.subject {
  font-size: 13.5px;
  font-weight: 700;
}
.hint {
  margin-top: 3px;
  font-size: 11px;
  color: var(--text-faint);
}
.commits {
  margin-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.cm {
  display: flex;
  align-items: baseline;
  gap: 7px;
  padding: 3px 6px;
  margin: 0 -6px;
  border-radius: 5px;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
}
.cm:hover {
  background: var(--hover);
}
.cm .s {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.mono {
  font-family: var(--font-code);
  font-size: 11.5px;
  color: var(--accent);
}
.dim {
  color: var(--text-faint);
  font-weight: 400;
  font-size: 11px;
}
.files {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.sec-head {
  height: 30px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  padding: 0 12px;
  font-size: 11.5px;
  font-weight: 700;
  color: var(--text-dim);
}
.loading {
  padding: 16px 12px;
  color: var(--text-faint);
}
.scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
}
</style>
