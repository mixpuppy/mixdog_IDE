<script setup lang="ts">
/**
 * Development environment check (first run on a new PC, or from the welcome screen):
 * Git, JDK, Tomcat and Claude Code, each with what to do when it is missing.
 */
import { ref, onMounted } from 'vue'
import Sheet from './Sheet.vue'
import Downloads from './Downloads.vue'
import { store } from '../store'
import { toast } from '../ide'
import { checkAvailable } from '../ai'
import type { JdkInfo, TomcatInfo } from '../types'

interface Env {
  git: { version: string; path: string } | null
  jdks: JdkInfo[]
  tomcats: TomcatInfo[]
  claude: string | null
}
const env = ref<Env | null>(null)
const checking = ref(false)
const busy = ref('')

async function check(): Promise<void> {
  checking.value = true
  try {
    env.value = (await window.api.env.check()) as unknown as Env
    void checkAvailable()
  } finally {
    checking.value = false
  }
}
onMounted(check)

function copy(cmd: string, what: string): void {
  void navigator.clipboard.writeText(cmd).then(() => toast(`${what} 설치 명령을 복사했습니다. PowerShell 에 붙여 넣으세요.`, 'ok'))
}

async function getJdk(major: number): Promise<void> {
  busy.value = `jdk${major}`
  try {
    await window.api.jdk.download(major)
    toast(`JDK ${major} 를 받았습니다`, 'ok')
    await check()
  } catch {
    /* toast via event */
  } finally {
    busy.value = ''
  }
}

async function getTomcat(major: number): Promise<void> {
  busy.value = `tc${major}`
  try {
    await window.api.tomcat.download(major)
    toast(`Tomcat ${major} 을 받았습니다`, 'ok')
    await check()
  } catch {
    /* toast via event */
  } finally {
    busy.value = ''
  }
}

const GIT_CMD = 'winget install --id Git.Git -e'
const CLAUDE_CMD = 'irm https://claude.ai/install.ps1 | iex'
</script>

<template>
  <Sheet title="개발 환경 점검" :width="620" @close="store.dialog = null">
    <p class="lead">이 PC 에서 IDE 가 쓰는 도구들입니다. 없는 것은 여기서 받거나 설치 명령을 복사해 PowerShell 에서 실행하세요.</p>

    <div v-if="!env" class="dim pad">확인 중…</div>
    <div v-else class="list">
      <!-- Git -->
      <div class="item">
        <span class="mark" :class="env.git ? 'ok' : 'no'">{{ env.git ? '✓' : '✕' }}</span>
        <div class="body">
          <div class="name">Git <span v-if="env.git" class="dim">{{ env.git.version }}</span></div>
          <div v-if="env.git" class="sub">{{ env.git.path }}</div>
          <template v-else>
            <div class="sub">Git 화면, 브랜치, MR 충돌 해결에 필요합니다.</div>
            <div class="acts">
              <code class="cmd" title="클릭하면 복사" @click="copy(GIT_CMD, 'Git')">{{ GIT_CMD }}</code>
            </div>
          </template>
        </div>
      </div>

      <!-- JDK -->
      <div class="item">
        <span class="mark" :class="env.jdks.length ? 'ok' : 'no'">{{ env.jdks.length ? '✓' : '✕' }}</span>
        <div class="body">
          <div class="name">JDK <span v-if="env.jdks.length" class="dim">{{ env.jdks.length }}개</span></div>
          <div v-for="j in env.jdks.slice(0, 4)" :key="j.home" class="sub">Java {{ j.major }} · {{ j.version }} — {{ j.home }}</div>
          <div v-if="!env.jdks.length" class="sub">빌드와 Tomcat 실행에 필요합니다. 프로젝트에 맞는 버전을 받으세요 (Eclipse Temurin, IDE 전용 폴더에 설치).</div>
          <div class="acts">
            <button v-for="m in [21, 17, 11, 8]" :key="m" class="btn small" :disabled="!!busy" @click="getJdk(m)">
              {{ busy === `jdk${m}` ? '받는 중…' : `JDK ${m} 받기` }}
            </button>
          </div>
        </div>
      </div>

      <!-- Tomcat -->
      <div class="item">
        <span class="mark" :class="env.tomcats.length ? 'ok' : 'no'">{{ env.tomcats.length ? '✓' : '✕' }}</span>
        <div class="body">
          <div class="name">Tomcat <span v-if="env.tomcats.length" class="dim">{{ env.tomcats.length }}개</span></div>
          <div v-for="t in env.tomcats.slice(0, 4)" :key="t.home" class="sub">Tomcat {{ t.version }} — {{ t.home }}</div>
          <div v-if="!env.tomcats.length" class="sub">웹 프로젝트 실행에 필요합니다. 받은 뒤 프로젝트의 실행 구성에서 고르세요.</div>
          <div class="acts">
            <button v-for="m in [9, 10, 11]" :key="m" class="btn small" :disabled="!!busy" @click="getTomcat(m)">
              {{ busy === `tc${m}` ? '받는 중…' : `Tomcat ${m} 받기` }}
            </button>
          </div>
        </div>
      </div>

      <!-- Claude Code -->
      <div class="item">
        <span class="mark" :class="env.claude ? 'ok' : 'no'">{{ env.claude ? '✓' : '✕' }}</span>
        <div class="body">
          <div class="name">Claude Code</div>
          <div v-if="env.claude" class="sub">{{ env.claude }}</div>
          <template v-else>
            <div class="sub">Claude 패널에 필요합니다. 설치한 뒤 터미널에서 <code>claude</code> 를 한 번 실행해 구독 계정으로 로그인하세요.</div>
            <div class="acts">
              <code class="cmd" title="클릭하면 복사" @click="copy(CLAUDE_CMD, 'Claude Code')">{{ CLAUDE_CMD }}</code>
            </div>
          </template>
        </div>
      </div>

      <Downloads />
    </div>

    <template #footer>
      <span class="hint">설치한 뒤 [다시 확인] 을 누르면 IDE 를 다시 켜지 않아도 됩니다.</span>
      <button class="btn" :disabled="checking" @click="check">{{ checking ? '확인 중…' : '다시 확인' }}</button>
      <button class="primary-btn" @click="store.dialog = null">닫기</button>
    </template>
  </Sheet>
</template>

<style scoped>
.lead {
  margin: 0 0 12px;
  color: var(--text-dim);
  font-size: 12.5px;
}
.pad {
  padding: 12px 0;
}
.list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.item {
  display: flex;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
}
.mark {
  width: 20px;
  height: 20px;
  flex-shrink: 0;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  font-weight: 700;
  color: #fff;
}
.mark.ok {
  background: var(--green);
}
.mark.no {
  background: var(--red);
}
.body {
  flex: 1;
  min-width: 0;
}
.name {
  font-weight: 600;
}
.dim {
  color: var(--text-dim);
  font-weight: 400;
  margin-left: 4px;
}
.sub {
  font-size: 12px;
  color: var(--text-dim);
  margin-top: 3px;
  word-break: break-all;
}
.acts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}
.cmd {
  cursor: pointer;
  user-select: all;
  padding: 3px 8px;
  border-radius: 5px;
  background: var(--hover);
  font-size: 12px;
}
.hint {
  margin-right: auto;
  font-size: 11.5px;
  color: var(--text-dim);
}
</style>
