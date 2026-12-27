// 用 GitHub Git Data API 把本地文件推成一个 commit（只追加一个 commit，不改历史）。
// 用法：node scripts/publish.mjs [tokenFile] [--dry]
// token 也可以用环境变量 GITHUB_TOKEN_FILE 或 GITHUB_TOKEN 提供。
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'

const OWNER = 'hanbingzhiyao'
const REPO = 'deepseek-everything-plus'
const BRANCH = 'main'
const ROOT = path.resolve(import.meta.dirname, '..')

const DRY = process.argv.includes('--dry')
const tokenFile = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : process.env.GITHUB_TOKEN_FILE
const token = (tokenFile ? await readFile(tokenFile, 'utf8') : (process.env.GITHUB_TOKEN || '')).trim()
if (!token && !DRY) {
  console.error('缺少 token：传 tokenFile 参数，或设置 GITHUB_TOKEN_FILE / GITHUB_TOKEN')
  process.exit(2)
}

const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'))

// 要推送的文件（docs/PROJECT.md 是内部记录，不推；bin/es.exe 由 .gitignore 排除，随 npm 包/Release 资产分发）
const FILES = [
  'README.md',
  'package.json',
  'cordis.patch.yml',
  'index.js',
  'LICENSE',
  'LICENSE-ES.txt',
  'THIRD-PARTY-NOTICES.md',
  '.gitignore',
  'icon.svg',
  'assets/icon-180.png',
  'docs/DETAIL.md',
  'docs/preview.svg',
  'locale/zh.json',
  'locale/en.json',
  'scripts/selftest.mjs',
  'scripts/test-multi.mjs',
  'scripts/test-multiterm.mjs',
  'scripts/test-config.mjs',
  'scripts/check-artwork.mjs',
  'scripts/test-autodownload.mjs',
  'scripts/test-contract.mjs',
  'scripts/release.mjs',
  'scripts/submit-awesome.mjs',
  'scripts/measure-tokens.mjs',
  'scripts/publish.mjs',
  'ci/release.yml',
]

async function loadFiles() {
  const out = []
  for (const rel of FILES) {
    const abs = path.join(ROOT, rel)
    try {
      const st = await stat(abs)
      out.push({ rel, abs, size: st.size })
    } catch {
      console.log(`missing ${rel}`)
    }
  }
  return out
}

if (DRY) {
  for (const f of await loadFiles()) console.log(`${String(f.size).padStart(7)} ${f.rel}`)
  console.log(`dry run: ${FILES.length} files, version ${pkg.version}`)
  process.exit(0)
}

const API = `https://api.github.com/repos/${OWNER}/${REPO}`
const headers = {
  authorization: `Bearer ${token}`,
  accept: 'application/vnd.github+json',
  'user-agent': 'dsh-everything-plus-publish',
  'content-type': 'application/json',
}

async function api(url, init = {}) {
  const res = await fetch(url, { ...init, headers: { ...headers, ...(init.headers || {}) } })
  const text = await res.text()
  let body
  try { body = text ? JSON.parse(text) : null } catch { body = text }
  if (!res.ok) {
    const err = new Error(`${res.status} ${res.statusText} ${url} :: ${text.slice(0, 300)}`)
    err.status = res.status
    err.body = body
    throw err
  }
  return body
}

const ref = await api(`${API}/git/ref/heads/${BRANCH}`)
const parent = ref.object.sha
const parentCommit = await api(`${API}/git/commits/${parent}`)
const baseTree = parentCommit.tree.sha
console.log(`base ${parent.slice(0, 8)} tree=${baseTree.slice(0, 8)}`)

const files = await loadFiles()
const tree = []
for (const f of files) {
  const bytes = await readFile(f.abs)
  const blob = await api(`${API}/git/blobs`, {
    method: 'POST',
    body: JSON.stringify({ content: bytes.toString('base64'), encoding: 'base64' }),
  })
  tree.push({ path: f.rel, mode: '100644', type: 'blob', sha: blob.sha })
  console.log(`blob ${f.rel} -> ${blob.sha.slice(0, 8)} ${bytes.length}B`)
}

const newTree = await api(`${API}/git/trees`, {
  method: 'POST',
  body: JSON.stringify({ base_tree: baseTree, tree }),
})
console.log(`tree ${newTree.sha.slice(0, 8)} entries=${tree.length}`)

const message = [
  `feat: dsh-everything-plus ${pkg.version}`,
  '',
  '- pagination via -viewport-offset/-viewport-count; exact total; offset capped at 10000',
  '- quoted phrases and dash-leading terms fixed; unclosed quotes and /-terms error clearly',
  '- content: search refused by default (contentSearch:true opt-in); count supports queries groups; >10 queries error',
  '- per-apply isolated config; SHA-256 checked managed cache with atomic install; strict CSV parsing; reveal waits spawn',
  '- align DSH 0.3 tool contract: exec.signal cancellation, isConcurrencySafe on read-only tools, engines ^0.3.0-rc.2',
  '- narrow npm files (exclude internal project doc); release asset naming unified; add contract tests',
].join('\n')

const commit = await api(`${API}/git/commits`, {
  method: 'POST',
  body: JSON.stringify({ message, tree: newTree.sha, parents: [parent] }),
})
await api(`${API}/git/refs/heads/${BRANCH}`, {
  method: 'PATCH',
  body: JSON.stringify({ sha: commit.sha }),
})
console.log(`PUSHED ${commit.sha}`)
console.log(`https://github.com/${OWNER}/${REPO}/commit/${commit.sha}`)
