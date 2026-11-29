// 模拟「别的电脑上没有 es.exe」：从一个不含 bin/es.exe 的安装副本出发，
// 验证 autoDownload 能真下载、校验 SHA256、落盘并被采用。
import path from 'node:path'
import os from 'node:os'
import { mkdtemp, stat } from 'node:fs/promises'

const pkgDir = process.argv[2]
if (!pkgDir) {
  console.error('usage: node test-autodownload.mjs <packageDir>')
  process.exit(2)
}

const { apply } = await import('file:///' + pkgDir.replace(/\\/g, '/') + '/index.js')

const defs = new Map()
const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'dshev-cache-'))
const ctx = {
  inject(names, fn) {
    if (names.includes('tools')) fn({ effect: (r) => r(), tools: { register: (d) => (defs.set(d.name, d), () => {}) } })
    if (names.includes('systemPrompt')) fn({ systemPrompt: { section: () => {} } })
  },
}

// 模拟「包里没有 bin/es.exe、系统里也没有」：esPath 留空，cacheDir 指到空目录
apply(ctx, { cacheDir, autoDownload: true })

const status = defs.get('everything_status')
const search = defs.get('everything_search')

console.log('--- status before search ---')
console.log(status.output.render({}, await status.execute({}))[0].text)

const t0 = Date.now()
const searchValue = await search.execute({ query: 'ext:exe', path: 'P:\\everything', maxResults: 3 })
console.log('--- search (should trigger download) ---')
console.log(search.output.render({}, searchValue)[0].text)
console.log('search elapsed', Date.now() - t0, 'ms')

const value = await status.execute({})
const text = status.output.render({}, value)[0].text

console.log('--- status after search ---')
console.log(text)

const downloaded = path.join(cacheDir, 'es.exe')
let ok = false
try {
  const st = await stat(downloaded)
  ok = st.size > 100000
  console.log(`cached es.exe ${st.size}B at ${downloaded}`)
} catch {
  console.log('cached es.exe MISSING')
}

const s = value.status ?? value
console.log('esSource =', s.esSource, '| esVersion =', s.esVersion, '| everything =', s.everythingVersion)
console.log(ok && s.esSource === 'downloaded' ? 'AUTODOWNLOAD PASS' : 'AUTODOWNLOAD FAIL')
process.exit(ok ? 0 : 1)
