// 鐢?Git Data API 涓€娆℃€ф彁浜ゆ暣涓彃浠剁洰褰曪紙鍗?commit锛屾敮鎸佷簩杩涘埗锛?// 鐢ㄦ硶锛歯ode scripts/publish.mjs <tokenFile> [--dry]
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'

const OWNER = 'hanbingzhiyao'
const REPO = 'deepseek-everything-plus'
const BRANCH = 'main'
const ROOT = path.resolve(import.meta.dirname, '..')

const tokenFile = process.argv[2] || process.env.GITHUB_TOKEN_FILE
if (!tokenFile) {
  console.error('缂哄皯 token 鏂囦欢璺緞')
  process.exit(2)
}
const token = (await readFile(tokenFile, 'utf8')).trim()
const API = `https://api.github.com/repos/${OWNER}/${REPO}`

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
  'ci/release.yml',
  'scripts/measure-tokens.mjs',
  'scripts/publish.mjs',
]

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

const tree = []
for (const rel of FILES) {
  const abs = path.join(ROOT, rel)
  try { await stat(abs) } catch { console.log(`missing ${rel}`); continue }
  const bytes = await readFile(abs)
  const blob = await api(`${API}/git/blobs`, {
    method: 'POST',
    body: JSON.stringify({ content: bytes.toString('base64'), encoding: 'base64' }),
  })
  tree.push({ path: rel, mode: '100644', type: 'blob', sha: blob.sha })
  console.log(`blob ${rel} -> ${blob.sha.slice(0, 8)} ${bytes.length}B`)
}

const newTree = await api(`${API}/git/trees`, {
  method: 'POST',
  body: JSON.stringify({ base_tree: baseTree, tree }),
})
console.log(`tree ${newTree.sha.slice(0, 8)} entries=${tree.length}`)

const message = [
  'feat: dsh-everything-plus 1.1.0',
  '',
  '- batch search: queries[] runs up to 10 patterns in parallel',
  '- field trimming via fields[] keeps responses small',
  '- bundled es.exe 1.1.1.40 with SHA256-verified auto download',
  '- configurable esPath / defaultLimit / timeoutMs / cacheDir / autoDownload',
  '- icon, detail preview, MIT + ES licenses, docs and test scripts',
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
