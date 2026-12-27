// 阶段 2：fork awesome-dsh-plugin，加一个条目文件，开 PR（可重复执行，更新已有分支）
import { readFile } from 'node:fs/promises'

const ME = 'hanbingzhiyao'
const UP = 'awesome-dsh-plugin'
const UPREPO = 'awesome-dsh-plugin'
const BRANCH = 'add/dsh-everything-plus'
const token = (await readFile(process.argv[2], 'utf8')).trim()
const headers = {
  authorization: `Bearer ${token}`,
  accept: 'application/vnd.github+json',
  'user-agent': 'dsh-publish',
  'content-type': 'application/json',
}

async function api(url, init = {}) {
  const res = await fetch(url, { ...init, headers: { ...headers, ...(init.headers || {}) } })
  const text = await res.text()
  let body
  try { body = text ? JSON.parse(text) : null } catch { body = text }
  return { ok: res.ok, status: res.status, body, text }
}

async function must(url, init) {
  const r = await api(url, init)
  if (!r.ok) throw new Error(`${r.status} ${url} :: ${r.text.slice(0, 300)}`)
  return r.body
}

const ENTRY = [
  'url: https://github.com/hanbingzhiyao/deepseek-everything-plus',
  'name: hanbingzhiyao/deepseek-everything-plus',
  'category: tools',
  'description:',
  '  en: Filename and metadata search over the local Everything index, with parallel multi-pattern queries, real pagination, field trimming, and a count step before fetching results.',
  '  zh: 在本地 Everything 索引上按文件名/路径/元数据检索，支持最多 10 组并行查询、真实翻页、字段裁剪，并可先计数再取结果；默认不搜正文。',
  'icon: https://raw.githubusercontent.com/hanbingzhiyao/deepseek-everything-plus/main/assets/icon-180.png',
  'tarball: https://github.com/hanbingzhiyao/deepseek-everything-plus/releases/latest/download/dsh-everything-plus.tgz',
  '',
].join('\n')

const FILE = `data/plugins/${ME}__deepseek-everything-plus.yml`

// 1) fork（已存在就复用）
const forkRes = await api(`https://api.github.com/repos/${UP}/${UPREPO}/forks`, {
  method: 'POST',
  body: JSON.stringify({ default_branch_only: true }),
})
console.log('fork status', forkRes.status)

let forkSha
for (let i = 0; i < 30; i++) {
  const r = await api(`https://api.github.com/repos/${ME}/${UPREPO}/git/ref/heads/main`)
  if (r.ok) { forkSha = r.body.object.sha; break }
  await new Promise((r2) => setTimeout(r2, 2000))
}
if (!forkSha) throw new Error('fork 未就绪')
console.log('fork head', forkSha.slice(0, 8))

// 已有分支就基于它继续提交，保证 PR 里始终只有一个提交
const existingRef = await api(`https://api.github.com/repos/${ME}/${UPREPO}/git/ref/heads/${BRANCH}`)
const parentSha = existingRef.ok ? existingRef.body.object.sha : forkSha
const base = await must(`https://api.github.com/repos/${ME}/${UPREPO}/git/commits/${parentSha}`)

const blob = await must(`https://api.github.com/repos/${ME}/${UPREPO}/git/blobs`, {
  method: 'POST',
  body: JSON.stringify({ content: Buffer.from(ENTRY, 'utf8').toString('base64'), encoding: 'base64' }),
})
const tree = await must(`https://api.github.com/repos/${ME}/${UPREPO}/git/trees`, {
  method: 'POST',
  body: JSON.stringify({
    base_tree: base.tree.sha,
    tree: [{ path: FILE, mode: '100644', type: 'blob', sha: blob.sha }],
  }),
})
const commit = await must(`https://api.github.com/repos/${ME}/${UPREPO}/git/commits`, {
  method: 'POST',
  body: JSON.stringify({
    message: `Add ${ME}/deepseek-everything-plus`,
    tree: tree.sha,
    parents: [parentSha],
  }),
})

if (existingRef.ok) {
  await must(`https://api.github.com/repos/${ME}/${UPREPO}/git/refs/heads/${BRANCH}`, {
    method: 'PATCH',
    body: JSON.stringify({ sha: commit.sha, force: true }),
  })
  console.log('branch updated', BRANCH, commit.sha.slice(0, 8))
} else {
  await must(`https://api.github.com/repos/${ME}/${UPREPO}/git/refs`, {
    method: 'POST',
    body: JSON.stringify({ ref: `refs/heads/${BRANCH}`, sha: commit.sha }),
  })
  console.log('branch created', BRANCH, commit.sha.slice(0, 8))
}

// 3) 开 PR（已有就报告）
const open = await api(`https://api.github.com/repos/${UP}/${UPREPO}/pulls?head=${ME}:${BRANCH}&state=open`)
if (open.ok && Array.isArray(open.body) && open.body.length) {
  console.log('PR open:', open.body[0].html_url)
} else {
  const pr = await must(`https://api.github.com/repos/${UP}/${UPREPO}/pulls`, {
    method: 'POST',
    body: JSON.stringify({
      title: `Add ${ME}/deepseek-everything-plus`,
      head: `${ME}:${BRANCH}`,
      base: 'main',
      body: [
        '在本地 Everything 索引上按文件名检索，作为 `glob` / 递归列举的替代。',
        '',
        '**四个工具**：',
        '',
        '- `everything_search` — 查询，支持 `queries[]` 最多 10 组并行、`fields[]` 字段裁剪、真实翻页（`-viewport-offset`，offset 上限 10000，自动补总数）、sort/regex/matchPath 等；默认只匹配文件名/路径/元数据，正文检索需 `contentSearch:true`。',
        '- `everything_count` — 只取命中数与总大小（支持 `queries[]` 分组），避免把上万条结果拉进上下文。',
        '- `everything_status` — 检查 Everything 是否运行、es.exe 版本与来源、已索引的卷。',
        '- `everything_reveal` — 在资源管理器中定位某个路径。',
        '',
        '**安装**：仓库根有 `dsh.bundle` 与 `cordis.patch.yml`；`package.json` 的 `os` 为 `win32`（Everything 只有 Windows 版），非 Windows 上不注册任何工具。',
        '',
        '**es.exe**：随包携带官方 ES 1.1.1.40；若被裁剪则首次搜索自动从 voidtools 下载并校验 SHA256。',
        '',
        '**预构建包**：`dsh-everything-plus.tgz` 已附在 v1.1.1 Release（含 `bin/es.exe`）；`tarball` 指向 `releases/latest/download/`，文件名不含版本号，不会随发版失效。',
        '',
        '说明：仓库创建于 2026-11-29，`repo age` 的 1 天门槛会先给红叉，但 gate 结论会自动重跑，几小时后自行达标。',
      ].join('\n'),
    }),
  })
  console.log('PR opened:', pr.html_url)
}
