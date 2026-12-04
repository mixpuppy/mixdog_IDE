<script setup lang="ts">
/** Every keyboard shortcut in one place (opened with Ctrl+Shift+/ or from the project menu). */
import { ref, computed, onMounted, nextTick } from 'vue'
import Sheet from './Sheet.vue'
import { store } from '../store'
import { autoSave, setAutoSave } from '../editnav'

const GROUPS: { title: string; keys: [string, string][] }[] = [
  {
    title: '찾기 · 이동',
    keys: [
      ['어디서나 찾기', 'Shift 두 번'],
      ['클래스로 이동', 'Ctrl + N'],
      ['파일로 이동', 'Ctrl + Shift + N'],
      ['최근 파일', 'Ctrl + E'],
      ['경로에서 찾기 / 바꾸기', 'Ctrl + Shift + F / R'],
      ['정의로 이동 (Ctrl + 클릭도 가능)', 'Ctrl + B'],
      ['뒤로 / 앞으로 (마우스 옆 버튼도 가능)', 'Ctrl + Alt + ← / →'],
      ['파일 안에서 찾기 / 바꾸기', 'Ctrl + F / Ctrl + R']
    ]
  },
  {
    title: '편집',
    keys: [
      ['저장', 'Ctrl + S'],
      ['줄 복제 / 삭제', 'Ctrl + D / Ctrl + Y'],
      ['코드 정렬', 'Ctrl + Alt + L'],
      ['주석 토글', 'Ctrl + /'],
      ['줄 위아래로 옮기기', 'Alt + ↑ / ↓'],
      ['다중 커서', 'Alt + 클릭'],
      ['아래에 줄 넣기 (.sql 은 문장 실행)', 'Ctrl + Enter']
    ]
  },
  {
    title: '탭 · 창',
    keys: [
      ['탭 닫기 (가운데 클릭도 가능)', 'Ctrl + F4'],
      ['닫은 탭 다시 열기', 'Ctrl + Shift + T'],
      ['프로젝트 창', 'Alt + 1'],
      ['이름 바꾸기 (프로젝트 트리에서)', 'F2 / Shift + F6'],
      ['Git 화면', 'Alt + 9'],
      ['터미널', 'Alt + F12'],
      ['브랜치 팝업', 'Ctrl + Shift + `'],
      ['프로젝트 열기', 'Ctrl + Shift + O'],
      ['프로젝트 설정', 'Ctrl + Alt + Shift + S']
    ]
  },
  {
    title: '빌드 · 실행 · 디버그',
    keys: [
      ['빌드', 'Ctrl + F9'],
      ['Tomcat 실행 / 디버그', 'Shift + F10 / Shift + F9'],
      ['중지', 'Ctrl + F2'],
      ['중단점 토글', 'Ctrl + F8'],
      ['계속 / 한 줄 실행', 'F9 / F8'],
      ['들어가기 / 나오기', 'F7 / Shift + F8']
    ]
  },
  {
    title: 'Git',
    keys: [
      ['커밋 여러 개 선택', 'Ctrl·Shift + 클릭'],
      ['선택 범위 늘리기', 'Shift + ↑ / ↓']
    ]
  },
  {
    title: 'AI',
    keys: [
      ['AI 패널 열기 / 닫기', 'Ctrl + Shift + A'],
      ['AI 넓게 보기 (에디터 숨기기)', 'Ctrl + Shift + M'],
      ['현재 파일·선택 줄을 AI 에 보내기', 'Ctrl + Alt + K']
    ]
  }
]

const q = ref('')
const input = ref<HTMLInputElement>()
onMounted(() => nextTick(() => input.value?.focus()))

const shown = computed(() => {
  const f = q.value.trim().toLowerCase()
  if (!f) return GROUPS
  return GROUPS.map((g) => ({ ...g, keys: g.keys.filter(([l, k]) => (l + ' ' + k).toLowerCase().includes(f)) })).filter((g) => g.keys.length)
})
</script>

<template>
  <Sheet title="단축키 안내" :width="640" @close="store.dialog = null">
    <input ref="input" v-model="q" class="input search" placeholder="기능이나 키로 찾기 (예: 탭, F8)" spellcheck="false" />
    <div class="groups">
      <div v-for="g in shown" :key="g.title" class="group">
        <div class="section-label">{{ g.title }}</div>
        <div v-for="[label, key] in g.keys" :key="label" class="row">
          <span>{{ label }}</span>
          <kbd>{{ key }}</kbd>
        </div>
      </div>
      <div v-if="!shown.length" class="empty">찾는 단축키가 없습니다</div>
    </div>

    <div class="prefs">
      <div class="section-label">편의 설정</div>
      <label class="check">
        <input type="checkbox" :checked="autoSave.on" @change="setAutoSave(($event.target as HTMLInputElement).checked)" />
        자동 저장 <span class="dim">— IDE 창에서 벗어나거나 다른 파일로 옮겨 갈 때 저장하지 않은 파일을 저장합니다</span>
      </label>
    </div>

    <template #footer>
      <span class="hint">이 창: Ctrl + Shift + /  ·  프로젝트 메뉴</span>
      <button class="primary-btn" @click="store.dialog = null">닫기</button>
    </template>
  </Sheet>
</template>

<style scoped>
.search {
  width: 100%;
  margin-bottom: 12px;
}
.groups {
  columns: 2;
  column-gap: 24px;
}
.group {
  break-inside: avoid;
  margin-bottom: 14px;
}
.row {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  padding: 3px 0;
  font-size: 12.5px;
}
kbd {
  flex-shrink: 0;
  font-family: inherit;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  border: 1px solid var(--border);
  background: var(--hover);
  color: var(--text-dim);
  white-space: nowrap;
}
.empty {
  color: var(--text-dim);
  padding: 8px 0;
}
.prefs {
  margin-top: 6px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
}
.check {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  margin-top: 6px;
}
.dim {
  color: var(--text-dim);
}
.hint {
  margin-right: auto;
  font-size: 11.5px;
  color: var(--text-dim);
}
</style>
