// 阶段 1：给仓库加 dsh-plugin topic、建 Release、上传预构建 tgz（版本从 package.json 读）
import { readFile } from 'node:fs/promises'
import path from 'node:path'

const OWNER = 'hanbingzhiyao'
const REPO = 'deepseek-everything-plus'
const pkg = JSON.parse(await readFile(path.resolve(import.meta.dirname, '..', 'package.json'), 'utf8'))
const VERSION = pkg.version
const PKG_NAME = pkg.name
const TAG = `v${VERSION}`
const ASSET = `${PKG_NAME}.tgz`
const TGZ = path.resolve(import.meta.dirname, '..', 'dist', `${PKG_NAME}-${VERSION}.tgz`)

const tokenFile = process.argv[2] || process.env.GITHUB_TOKEN_FILE
const token = (tokenFile ? await readFile(tokenFile, 'utf8') : (process.env.GITHUB_TOKEN || '')).trim()
if (!token) {
  console.error('缺少 token：传 tokenFile 参数，或设置 GITHUB_TOKEN_FILE / GITHUB_TOKEN')
  process.exit(2)
}
const API = `https://api.github.com/repos/${OWNER}/${REPO}`
const headers = {
  authorization: `Bearer ${token}`,
  accept: 'application/vnd.github+json',
  'user-agent': 'dsh-publish',
}

async function api(url, init = {}) {
  const res = await fetch(url, { ...init, headers: { ...headers, ...(init.headers || {}) } })
  const text = await res.text()
  let body
  try { body = text ? JSON.parse(text) : null } catch { body = text }
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} ${url} :: ${text.slice(0, 300)}`)
  return body
}

// 1) topics
const repo = await api(API)
const topics = new Set(repo.topics || [])
topics.add('dsh-plugin')
topics.add('everything')
topics.add('search')
const topicRes = await api(`${API}/topics`, {
  method: 'PUT',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ names: [...topics] }),
})
console.log('topics =', topicRes.names.join(', '))

// 2) release（已存在则复用）
let release
try {
  release = await api(`${API}/releases/tags/${TAG}`)
  console.log('release exists', release.id)
} catch {
  release = await api(`${API}/releases`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      tag_name: TAG,
      name: `${PKG_NAME} ${VERSION}`,
      body: [
        `Everything 文件搜索插件 ${VERSION}`,
        '',
        '- 分页改用 `-viewport-offset` / `-viewport-count`：第 2 页起正确，越界页不再把 offset 当总数',
        '- 满页但无更多结果时不再误报截断，`total` 精确到实际条数',
        '- 引号短语保持整体并去掉引号；`-文件` / `/文件` / `content:` / 未闭合引号给出明确报错',
        '- 默认拒绝正文检索语法（`content:`），需显式 `contentSearch:true`',
        '- `queries` 超过 10 条报错；`everything_count` 支持 `queries` 分组统计',
        '- 每次 apply 独立配置；CSV 缺列/缺文件报错；自动下载先校验再原子替换',
        '',
        `预构建包（含 \`bin/es.exe\`）：\`${ASSET}\``,
      ].join('\n'),
      draft: false,
      prerelease: false,
    }),
  })
  console.log('release created', release.id, release.html_url)
}

// 3) upload asset（同名已存在则跳过）
const existing = (release.assets || []).find((a) => a.name === ASSET)
if (existing) {
  console.log('asset exists', ASSET, existing.size, existing.browser_download_url)
} else {
  const bytes = await readFile(TGZ)
  const url = `https://uploads.github.com/repos/${OWNER}/${REPO}/releases/${release.id}/assets?name=${ASSET}`
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/gzip', 'content-length': String(bytes.length) },
    body: bytes,
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`upload ${res.status} :: ${text.slice(0, 300)}`)
  const asset = JSON.parse(text)
  console.log('asset uploaded', asset.name, asset.size)
  console.log('url', asset.browser_download_url)
}
console.log('stable url', `https://github.com/${OWNER}/${REPO}/releases/latest/download/${ASSET}`)
