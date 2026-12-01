/**
 * GitLab merge requests from inside the IDE (no browser): the project comes from the git remote,
 * the user's personal access token (scope "api") is kept encrypted with Windows DPAPI per host.
 *
 * Requests go through Electron's network stack (Windows certificate store), so a company GitLab
 * with an internal CA works the same as in the browser.
 */
import { app, net, safeStorage } from 'electron'
import { join } from 'path'
import { readFileSync, writeFileSync, mkdirSync } from 'fs'
import { git, GitError, needRoot, splitMessage, webUrl, parseNameStatus, status } from './git'
import { publish } from '../core/events'

/* ------------------------------------------------------------------ token storage */

const file = (): string => join(app.getPath('appData'), 'mixdog-ide', 'gitlab.json')

interface Store {
  /** host (https://gitlab.example.com) -> encrypted token (base64) */
  tokens: Record<string, string>
}

function load(): Store {
  try {
    const s = JSON.parse(readFileSync(file(), 'utf-8')) as Store
    s.tokens ??= {}
    return s
  } catch {
    return { tokens: {} }
  }
}

function save(s: Store): void {
  mkdirSync(join(app.getPath('appData'), 'mixdog-ide'), { recursive: true })
  writeFileSync(file(), JSON.stringify(s, null, 2), 'utf-8')
}

function tokenOf(host: string): string | null {
  const enc = load().tokens[host.toLowerCase()]
  if (!enc) return null
  try {
    return enc.startsWith('plain:') ? Buffer.from(enc.slice(6), 'base64').toString() : safeStorage.decryptString(Buffer.from(enc, 'base64'))
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ API */

export class GitLabError extends Error {
  constructor(
    message: string,
    public status = 0
  ) {
    super(message)
  }
}

async function api<T>(host: string, path: string, init: { method?: string; body?: unknown; token?: string } = {}): Promise<T> {
  const token = init.token ?? tokenOf(host)
  if (!token) throw new GitLabError('GitLab 토큰이 없습니다', 401)
  let res: Response
  try {
    res = await net.fetch(`${host}/api/v4${path}`, {
      method: init.method ?? 'GET',
      headers: { 'PRIVATE-TOKEN': token, 'Content-Type': 'application/json' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body)
    })
  } catch (e) {
    throw new GitLabError(`GitLab(${host})에 연결하지 못했습니다: ${(e as Error).message}`)
  }
  const text = await res.text()
  let data: unknown = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    /* html error page */
  }
  if (!res.ok) {
    const m = (data as { message?: unknown; error?: unknown } | null)?.message ?? (data as { error?: unknown } | null)?.error ?? text.slice(0, 200)
    const msg = typeof m === 'string' ? m : JSON.stringify(m)
    if (res.status === 401) throw new GitLabError('GitLab 토큰이 맞지 않거나 만료됐습니다. 토큰을 다시 등록하세요.', 401)
    if (res.status === 403) throw new GitLabError(`권한이 없습니다 (토큰에 api 권한이 있는지, 이 프로젝트에 MR 을 만들 수 있는지 확인하세요): ${msg}`, 403)
    if (res.status === 404) throw new GitLabError(`GitLab 에서 찾을 수 없습니다 (${path.split('?')[0]}): ${msg}`, 404)
    throw new GitLabError(`GitLab 오류 ${res.status}: ${msg}`, res.status)
  }
  return data as T
}

/** https://gitlab.example.com + group/sub/project from the remote of the branch's upstream (or origin) */
async function remoteOf(root: string, branch: string | null): Promise<{ host: string; project: string; remote: string; remoteBranch: string | null }> {
  const up = branch ? await git(root, ['rev-parse', '--abbrev-ref', `${branch}@{u}`]).then((s) => s.trim(), () => null) : null
  const remote = up ? up.slice(0, up.indexOf('/')) : 'origin'
  const url = await git(root, ['remote', 'get-url', remote]).then((s) => s.trim(), () => '')
  const web = url ? webUrl(url) : null
  if (!web) throw new GitLabError(`원격(${remote}) 주소를 웹 주소로 바꿀 수 없습니다`)
  const m = web.match(/^(https?:\/\/[^/]+)\/(.+)$/)
  if (!m) throw new GitLabError(`GitLab 프로젝트 주소가 아닙니다: ${web}`)
  return { host: m[1].toLowerCase(), project: m[2], remote, remoteBranch: up ? up.slice(remote.length + 1) : null }
}

interface GlUser {
  id: number
  username: string
  name: string
  avatar_url?: string
}

export interface MrInfo {
  host: string
  project: string
  hasToken: boolean
  /** the token's user, null when there is no (valid) token */
  me: GlUser | null
  tokenError?: string
  projectId: number | null
  defaultBranch: string | null
  /** source branch on the remote (null: not pushed yet) */
  remoteBranch: string | null
  /** local branch has commits that are not on the remote yet */
  unpushed: number
  targets: string[]
  title: string
  description: string
  /** an open MR for the same source → target */
  existing: { iid: number; url: string; title: string } | null
  /** link for creating it in the browser instead */
  webNewUrl: string
}

const enc = encodeURIComponent

/** Everything the MR form needs. */
export async function mrInfo(projectPath: string, branch: string, target: string | null): Promise<MrInfo> {
  const root = await needRoot(projectPath)
  const r = await remoteOf(root, branch)
  const remoteBranches = (await git(root, ['for-each-ref', '--format=%(refname:short)', `refs/remotes/${r.remote}`]))
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s && !s.endsWith('/HEAD'))
    .map((s) => s.slice(r.remote.length + 1))
  const unpushed = r.remoteBranch
    ? Number((await git(root, ['rev-list', '--count', `${r.remote}/${r.remoteBranch}..${branch}`]).catch(() => '0')).trim()) || 0
    : 0
  // title / description from the last commit of the branch (first line / the rest)
  const msg = splitMessage(await git(root, ['log', '-1', '--format=%B', branch]).catch(() => ''))
  const info: MrInfo = {
    host: r.host,
    project: r.project,
    hasToken: !!tokenOf(r.host),
    me: null,
    projectId: null,
    defaultBranch: null,
    remoteBranch: r.remoteBranch,
    unpushed,
    targets: remoteBranches.filter((b) => b !== r.remoteBranch),
    title: msg.subject,
    description: msg.body,
    existing: null,
    webNewUrl: `${r.host}/${r.project}/-/merge_requests/new?merge_request%5Bsource_branch%5D=${enc(r.remoteBranch ?? branch)}${target ? `&merge_request%5Btarget_branch%5D=${enc(target)}` : ''}`
  }
  if (!info.hasToken) return info
  try {
    info.me = await api<GlUser>(r.host, '/user')
    const p = await api<{ id: number; default_branch: string }>(r.host, `/projects/${enc(r.project)}`)
    info.projectId = p.id
    info.defaultBranch = p.default_branch
    const tgt = target ?? (remoteBranches.includes('develop') ? 'develop' : p.default_branch)
    if (r.remoteBranch && tgt) {
      const open = await api<{ iid: number; web_url: string; title: string }[]>(
        r.host,
        `/projects/${p.id}/merge_requests?state=opened&source_branch=${enc(r.remoteBranch)}&target_branch=${enc(tgt)}`
      )
      if (open[0]) info.existing = { iid: open[0].iid, url: open[0].web_url, title: open[0].title }
    }
  } catch (e) {
    info.tokenError = (e as Error).message
    if ((e as GitLabError).status === 401) info.me = null
  }
  return info
}

/** a host the MR form got from mrInfo (scheme + host only) */
const cleanHost = (h: string): string => {
  const m = h.trim().toLowerCase().match(/^(https?:\/\/[^/\s]+)\/?$/)
  if (!m) throw new GitLabError(`GitLab 주소가 올바르지 않습니다: ${h}`)
  return m[1]
}

/** Save (and check) a token for a GitLab host. Returns the token's user. */
export async function setToken(hostIn: string, token: string): Promise<GlUser> {
  const host = cleanHost(hostIn)
  const me = await api<GlUser>(host, '/user', { token: token.trim() })
  const s = load()
  s.tokens[host] = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(token.trim()).toString('base64') : 'plain:' + Buffer.from(token.trim()).toString('base64')
  save(s)
  publish('gitlab.token', { host, user: me.username })
  return me
}

export async function forgetToken(hostIn: string): Promise<void> {
  const host = cleanHost(hostIn)
  const s = load()
  delete s.tokens[host]
  save(s)
}

/** Project members matching a search (assignee / reviewer pickers). */
export async function searchUsers(hostIn: string, projectId: number, search: string): Promise<GlUser[]> {
  const host = cleanHost(hostIn)
  const list = await api<GlUser[]>(host, `/projects/${projectId}/users?per_page=20${search ? `&search=${enc(search)}` : ''}`)
  return list.map((u) => ({ id: u.id, username: u.username, name: u.name }))
}

export interface MrCreate {
  branch: string
  target: string
  title: string
  description: string
  draft: boolean
  assigneeId: number | null
  reviewerIds: number[]
  removeSourceBranch: boolean
  squash: boolean
}

/** Create the merge request. Returns its number and web link. */
export async function createMr(projectPath: string, req: MrCreate): Promise<{ iid: number; url: string }> {
  const root = await needRoot(projectPath)
  const r = await remoteOf(root, req.branch)
  if (!r.remoteBranch) throw new GitError(`'${req.branch}' 이(가) 아직 원격에 없습니다. 먼저 Push 하세요.`)
  const p = await api<{ id: number }>(r.host, `/projects/${enc(r.project)}`)
  const title = req.draft && !/^(draft|wip)\s*:/i.test(req.title.trim()) ? `Draft: ${req.title.trim()}` : req.title.trim()
  const body: Record<string, unknown> = {
    source_branch: r.remoteBranch,
    target_branch: req.target,
    title,
    description: req.description,
    remove_source_branch: req.removeSourceBranch,
    squash: req.squash
  }
  if (req.assigneeId) body.assignee_id = req.assigneeId
  if (req.reviewerIds.length) body.reviewer_ids = req.reviewerIds
  const mr = await api<{ iid: number; web_url: string }>(r.host, `/projects/${p.id}/merge_requests`, { method: 'POST', body })
  publish('git.mr.create', { project: r.project, iid: mr.iid, source: r.remoteBranch, target: req.target, url: mr.web_url })
  return { iid: mr.iid, url: mr.web_url }
}

/* ------------------------------------------------------------------ reviewing merge requests */

export interface MrListItem {
  iid: number
  title: string
  author: string
  source: string
  target: string
  draft: boolean
  /** plain Korean status: 병합 가능 / 충돌 / 확인 중 ... */
  status: string
  conflicts: boolean
  url: string
  updated: string
}

interface GlMr {
  iid: number
  title: string
  description: string
  author: GlUser
  assignee: GlUser | null
  reviewers?: GlUser[]
  source_branch: string
  target_branch: string
  draft?: boolean
  work_in_progress?: boolean
  merge_status: string
  detailed_merge_status?: string
  has_conflicts: boolean
  rebase_in_progress?: boolean
  merge_error?: string | null
  web_url: string
  updated_at: string
  sha: string
  state: string
  head_pipeline?: { status: string; web_url: string } | null
  user?: { can_merge: boolean }
  squash?: boolean
  force_remove_source_branch?: boolean
  diff_refs?: { base_sha: string | null; head_sha: string | null; start_sha: string | null } | null
}

/** detailed_merge_status (GitLab 15.6+) / merge_status → Korean */
function statusText(m: GlMr): string {
  const map: Record<string, string> = {
    mergeable: '병합 가능',
    conflict: '충돌',
    need_rebase: '리베이스 필요',
    not_approved: '승인 필요',
    ci_must_pass: '파이프라인 통과 필요',
    ci_still_running: '파이프라인 실행 중',
    draft_status: 'Draft',
    discussions_not_resolved: '토론 미해결',
    blocked_status: '다른 MR 에 막힘',
    checking: '확인 중',
    unchecked: '확인 전',
    not_open: '닫힘',
    requested_changes: '변경 요청됨'
  }
  if (m.state === 'merged') return '병합됨'
  if (m.state === 'closed') return '닫힘'
  const d = m.detailed_merge_status
  if (d && map[d]) return map[d]
  if (m.has_conflicts) return '충돌'
  if (m.merge_status === 'can_be_merged') return '병합 가능'
  if (m.merge_status === 'cannot_be_merged') return '병합 불가'
  return '확인 중'
}

/** why GitLab will refuse the merge right now (null = nothing known against it) */
function mergeBlock(m: GlMr): string | null {
  if (m.state !== 'opened') return null
  const d = m.detailed_merge_status
  const why: Record<string, string> = {
    conflict: '대상 브랜치와 충돌이 있어 병합할 수 없습니다.',
    need_rebase: '이 프로젝트는 Fast-forward 병합만 허용합니다. 소스 브랜치를 대상 브랜치 최신으로 리베이스해야 병합할 수 있습니다.',
    not_approved: '필요한 승인을 아직 받지 못했습니다.',
    ci_must_pass: '파이프라인이 성공해야 병합할 수 있습니다.',
    ci_still_running: '파이프라인이 아직 실행 중입니다. 끝난 뒤 병합할 수 있습니다.',
    draft_status: 'Draft MR 은 병합할 수 없습니다. 웹에서 Ready 로 바꾸세요.',
    discussions_not_resolved: '해결되지 않은 토론(코멘트)이 있습니다. 웹에서 모두 해결해야 병합할 수 있습니다.',
    blocked_status: '다른 MR 이 먼저 병합돼야 합니다.',
    requested_changes: '리뷰어가 변경을 요청했습니다.',
    jira_association_missing: '제목이나 설명에 Jira 이슈가 있어야 병합할 수 있습니다.',
    not_open: '열린 MR 이 아닙니다.'
  }
  if (d && why[d]) return why[d]
  if (!d && m.has_conflicts) return why.conflict
  if (m.merge_status === 'cannot_be_merged') return 'GitLab 이 이 MR 을 병합할 수 없다고 판단했습니다 (충돌 등). 웹에서 이유를 확인하세요.'
  return null
}

const CHECKING = new Set(['checking', 'unchecked', 'preparing', 'approvals_syncing', 'cannot_be_merged_recheck'])
const isChecking = (m: GlMr): boolean =>
  m.state === 'opened' && (m.detailed_merge_status ? CHECKING.has(m.detailed_merge_status) : CHECKING.has(m.merge_status))
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * An MR with its merge status worked out. GitLab computes it lazily ("확인 중" right after the MR is
 * created or its branches move), and merging during that time fails with 406: ask for a recheck and
 * wait a few seconds for the answer.
 */
async function getMr(host: string, id: number, iid: number, waitMs = 8000): Promise<GlMr> {
  const url = `/projects/${id}/merge_requests/${iid}`
  let m = await api<GlMr>(host, `${url}?with_merge_status_recheck=true&include_rebase_in_progress=true`)
  const until = Date.now() + waitMs
  while ((isChecking(m) || m.rebase_in_progress) && Date.now() < until) {
    await sleep(700)
    m = await api<GlMr>(host, `${url}?include_rebase_in_progress=true`)
  }
  return m
}

async function projectFor(projectPath: string): Promise<{ host: string; id: number; remote: string; project: string }> {
  const root = await needRoot(projectPath)
  // the current branch's remote (same as the MR form), origin when that is not a GitLab address
  const r = await remoteOf(root, 'HEAD').catch(() => remoteOf(root, null))
  const p = await api<{ id: number }>(r.host, `/projects/${enc(r.project)}`)
  return { host: r.host, id: p.id, remote: r.remote, project: r.project }
}

/** scope: review = 나에게 리뷰 요청 · assigned = 내가 담당 · mine = 내가 만든 · all = 열린 MR 전부 */
export async function listMrs(projectPath: string, scope: 'review' | 'assigned' | 'mine' | 'all'): Promise<{ host: string; me: GlUser; items: MrListItem[] }> {
  const p = await projectFor(projectPath)
  const me = await api<GlUser>(p.host, '/user')
  const filter = scope === 'review' ? `&reviewer_id=${me.id}` : scope === 'assigned' ? `&assignee_id=${me.id}` : scope === 'mine' ? `&author_id=${me.id}` : ''
  const list = await api<GlMr[]>(p.host, `/projects/${p.id}/merge_requests?state=opened&per_page=50&order_by=updated_at${filter}`)
  return {
    host: p.host,
    me,
    items: list.map((m) => ({
      iid: m.iid,
      title: m.title,
      author: m.author?.name ?? '',
      source: m.source_branch,
      target: m.target_branch,
      draft: !!(m.draft ?? m.work_in_progress),
      status: statusText(m),
      conflicts: m.has_conflicts || m.detailed_merge_status === 'conflict',
      url: m.web_url,
      updated: m.updated_at
    }))
  }
}

export interface MrDetail extends MrListItem {
  description: string
  assignee: string | null
  reviewers: string[]
  sha: string
  pipeline: string | null
  canMerge: boolean
  /** detailed_merge_status (or merge_status on old servers) */
  mergeCode: string
  /** why GitLab refuses the merge now, in Korean */
  block: string | null
  /** GitLab is still working out whether it can be merged */
  checking: boolean
  rebasing: boolean
  approvedBy: string[]
  approvedByMe: boolean
  /** approvals still needed (Premium rules), null when the server does not say */
  approvalsLeft: number | null
  squash: boolean
  removeSource: boolean
  /** changed files, from the local repository (after a fetch) */
  files: { path: string; from?: string; x: string }[]
  base: string | null
  head: string | null
  filesError?: string
  remote: string
}

export async function mrDetail(projectPath: string, iid: number): Promise<MrDetail> {
  const root = await needRoot(projectPath)
  const p = await projectFor(projectPath)
  const me = await api<GlUser>(p.host, '/user')
  const m = await getMr(p.host, p.id, iid)
  let approvedBy: string[] = []
  let approvedByMe = false
  let approvalsLeft: number | null = null
  try {
    const a = await api<{ approved_by: { user: GlUser }[]; approvals_left?: number }>(p.host, `/projects/${p.id}/merge_requests/${iid}/approvals`)
    approvedBy = a.approved_by.map((x) => x.user.name)
    approvedByMe = a.approved_by.some((x) => x.user.id === me.id)
    approvalsLeft = typeof a.approvals_left === 'number' ? a.approvals_left : null
  } catch {
    /* approvals API not available on this server */
  }
  // changed files: compare the remote branches locally (merge-base..source), like GitLab's "Changes"
  let files: MrDetail['files'] = []
  let base: string | null = null
  let head: string | null = null
  let filesError: string | undefined
  try {
    // GitLab keeps every MR's commits at refs/merge-requests/<iid>/head, so this works even when the
    // source branch was deleted (merged with "delete source branch") or lives under another name / fork
    const mrRef = `refs/remotes/${p.remote}/merge-requests/${iid}`
    try {
      await git(root, ['fetch', '--no-tags', p.remote, `+refs/merge-requests/${iid}/head:${mrRef}`, m.target_branch])
      head = mrRef
    } catch {
      await git(root, ['fetch', '--no-tags', p.remote, m.source_branch, m.target_branch])
      head = `${p.remote}/${m.source_branch}`
    }
    // GitLab's own base (what its "Changes" tab compares against), else the merge-base
    const glBase = m.diff_refs?.base_sha
    base = glBase && (await git(root, ['cat-file', '-e', `${glBase}^{commit}`]).then(() => true, () => false))
      ? glBase
      : (await git(root, ['merge-base', `${p.remote}/${m.target_branch}`, head])).trim()
    files = parseNameStatus(await git(root, ['diff', '--name-status', '-z', '-M', base, head])).map((f) => ({ path: f.path, from: f.from, x: f.x }))
  } catch (e) {
    filesError = `변경 파일을 가져오지 못했습니다: ${(e as Error).message}`
  }
  return {
    iid: m.iid,
    title: m.title,
    author: m.author?.name ?? '',
    source: m.source_branch,
    target: m.target_branch,
    draft: !!(m.draft ?? m.work_in_progress),
    status: statusText(m),
    conflicts: m.has_conflicts || m.detailed_merge_status === 'conflict',
    mergeCode: m.detailed_merge_status ?? m.merge_status,
    block: mergeBlock(m),
    checking: isChecking(m),
    rebasing: !!m.rebase_in_progress,
    url: m.web_url,
    updated: m.updated_at,
    description: m.description ?? '',
    assignee: m.assignee?.name ?? null,
    reviewers: (m.reviewers ?? []).map((r) => r.name),
    sha: m.sha,
    pipeline: m.head_pipeline?.status ?? null,
    canMerge: m.user?.can_merge ?? true,
    approvedBy,
    approvedByMe,
    approvalsLeft,
    squash: !!m.squash,
    removeSource: !!m.force_remove_source_branch,
    files,
    base,
    head,
    filesError,
    remote: p.remote
  }
}

export async function approveMr(projectPath: string, iid: number, approve: boolean, sha?: string): Promise<void> {
  const p = await projectFor(projectPath)
  await api(p.host, `/projects/${p.id}/merge_requests/${iid}/${approve ? 'approve' : 'unapprove'}`, { method: 'POST', body: approve && sha ? { sha } : {} })
  publish(approve ? 'git.mr.approve' : 'git.mr.unapprove', { project: p.project, iid })
}

export async function mergeMr(projectPath: string, iid: number, opts: { squash: boolean; removeSource: boolean; sha?: string }): Promise<{ state: string }> {
  const p = await projectFor(projectPath)
  const doMerge = (): Promise<{ state: string }> =>
    api<{ state: string }>(p.host, `/projects/${p.id}/merge_requests/${iid}/merge`, {
      method: 'PUT',
      body: { squash: opts.squash, should_remove_source_branch: opts.removeSource, ...(opts.sha ? { sha: opts.sha } : {}) }
    })
  let r: { state: string }
  try {
    r = await doMerge()
  } catch (e) {
    // 405/406/409/422: GitLab will not merge now. Find out why and say it plainly
    const code = e instanceof GitLabError ? e.status : 0
    if (![405, 406, 409, 422].includes(code ?? 0)) throw e
    const m = await getMr(p.host, p.id, iid)
    if (m.state === 'merged') return { state: 'merged' }
    const why = mergeBlock(m)
    if (why) throw new GitLabError(why, code)
    if (code === 409) throw new GitLabError('MR 을 연 뒤 소스 브랜치에 새 커밋이 올라왔습니다. 새로 고친 뒤 다시 병합하세요.', code)
    // status was still being worked out when we asked: now it is known and nothing blocks, try once more
    if (!isChecking(m)) {
      try {
        r = await doMerge()
        publish('git.mr.merge', { project: p.project, iid, state: r.state })
        return { state: r.state }
      } catch {
        /* fall through to the message below */
      }
    }
    throw new GitLabError(
      isChecking(m)
        ? 'GitLab 이 아직 병합 가능 여부를 확인하는 중입니다. 잠시 뒤 다시 시도하세요.'
        : `GitLab 이 병합을 거부했습니다 (${(e as Error).message}). 웹에서 이유를 확인하세요.`,
      code
    )
  }
  publish('git.mr.merge', { project: p.project, iid, state: r.state })
  return { state: r.state }
}

/** need_rebase: let GitLab rebase the source branch onto the target (no local work) */
export async function rebaseMr(projectPath: string, iid: number): Promise<void> {
  const p = await projectFor(projectPath)
  await api(p.host, `/projects/${p.id}/merge_requests/${iid}/rebase`, { method: 'PUT', body: {} })
  publish('git.mr.rebase', { project: p.project, iid })
  // runs in the background on the server: wait for it (up to a minute)
  const until = Date.now() + 60000
  let m = await api<GlMr>(p.host, `/projects/${p.id}/merge_requests/${iid}?include_rebase_in_progress=true`)
  while (m.rebase_in_progress && Date.now() < until) {
    await sleep(1000)
    m = await api<GlMr>(p.host, `/projects/${p.id}/merge_requests/${iid}?include_rebase_in_progress=true`)
  }
  if (m.merge_error) throw new GitLabError(`리베이스하지 못했습니다: ${m.merge_error}. 충돌이 있으면 '충돌 해결' 로 로컬에서 해결하세요.`)
  if (m.rebase_in_progress) throw new GitLabError('리베이스가 아직 진행 중입니다. 잠시 뒤 새로 고쳐 확인하세요.')
}

export async function closeMr(projectPath: string, iid: number): Promise<void> {
  const p = await projectFor(projectPath)
  await api(p.host, `/projects/${p.id}/merge_requests/${iid}`, { method: 'PUT', body: { state_event: 'close' } })
  publish('git.mr.close', { project: p.project, iid })
}

/**
 * Resolve an MR's conflicts locally (what IntelliJ does): bring the source branch up to date,
 * merge the target branch into it, and return the conflicted files. After they are resolved the
 * merge is committed and pushed, and GitLab sees the MR as mergeable.
 */
export const DIRTY_MSG = '커밋하지 않은 변경이 있습니다. 커밋하거나 스태시한 뒤 다시 시도하세요 (충돌 해결을 위해 소스 브랜치로 전환합니다).'

export async function prepareMrMerge(
  projectPath: string,
  source: string,
  target: string,
  autoStash = false
): Promise<{ branch: string; conflicts: string[]; merged: boolean; stashed: { branch: string; message: string } | null }> {
  const root = await needRoot(projectPath)
  const st = await status(projectPath)
  if (!st) throw new GitError('Git 저장소가 아닙니다')
  if (st.state) throw new GitError(`이미 진행 중인 작업이 있습니다 (${st.state}). 먼저 끝내거나 취소하세요.`)
  let stashed: { branch: string; message: string } | null = null
  if (st.staged.length || st.unstaged.some((f) => f.x !== '?')) {
    if (!autoStash) throw new GitError(DIRTY_MSG)
    // park the work in progress (new files stay: they do not block switching branches)
    const from = st.branch ?? (await git(root, ['rev-parse', 'HEAD'])).trim()
    const message = `mixdog: MR 충돌 해결 전 작업 (${from}) ${new Date().toLocaleString()}`
    await git(root, ['stash', 'push', '-m', message])
    stashed = { branch: from, message }
    publish('git.stash.push', { message })
  }
  const { remote } = await remoteOf(root, null)
  await git(root, ['fetch', '--no-tags', remote, source, target])
  const local = await git(root, ['rev-parse', '--verify', '-q', `refs/heads/${source}`]).then(() => true, () => false)
  if (local) {
    await git(root, ['checkout', source])
    // the remote branch may have newer commits (someone else pushed): take them first
    await git(root, ['merge', '--ff-only', `${remote}/${source}`]).catch(() => {
      throw new GitError(
        `로컬 '${source}' 와 원격 브랜치가 서로 다른 커밋을 갖고 있습니다. 먼저 Pull 로 맞춘 뒤 다시 시도하세요.` +
          (stashed ? ` (작업 중이던 변경은 스태시에 보관돼 있습니다: ${stashed.message})` : '')
      )
    })
  } else {
    await git(root, ['checkout', '-b', source, '--track', `${remote}/${source}`])
  }
  publish('git.mr.resolve', { source, target })
  try {
    await git(root, ['merge', '--no-ff', '--no-edit', `${remote}/${target}`])
    return { branch: source, conflicts: [], merged: true, stashed }
  } catch (e) {
    const after = await status(projectPath)
    if (after?.conflicts.length) return { branch: source, conflicts: after.conflicts.map((f) => f.path), merged: false, stashed }
    throw e
  }
}

/** after an MR's conflicts are resolved: back to the branch the user was on, and their parked work */
export async function restoreMrStash(projectPath: string, branch: string, message: string): Promise<{ restored: boolean }> {
  const root = await needRoot(projectPath)
  const st = await status(projectPath)
  if (!st) throw new GitError('Git 저장소가 아닙니다')
  if (st.state) throw new GitError(`아직 진행 중인 작업이 있습니다 (${st.state}). 충돌 해결을 먼저 끝내세요.`)
  if (st.staged.length || st.unstaged.some((f) => f.x !== '?')) {
    throw new GitError('지금 브랜치에 커밋하지 않은 변경이 있습니다. 커밋하거나 정리한 뒤 다시 시도하세요.')
  }
  if (st.branch !== branch) await git(root, ['checkout', branch])
  const list = await git(root, ['stash', 'list', '--format=%gd%x1f%s'])
  const hit = list.split('\n').map((l) => l.split('\x1f')).find(([, s]) => s && s.includes(message))
  if (!hit) {
    publish('git.checkout', { target: branch })
    return { restored: false }
  }
  await git(root, ['stash', 'pop', hit[0]]).catch((e) => {
    throw new GitError(`스태시를 꺼내다 충돌이 났습니다. Git 화면에서 충돌을 해결하세요: ${(e as Error).message}`)
  })
  publish('git.stash.pop', { message })
  return { restored: true }
}
