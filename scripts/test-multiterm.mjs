// 回归：多词查询（含空格）必须与 es.exe 直接命令行一致
// 背景：es.exe 对「含空格的单个参数」会当字面串 → `q ext:jpg` 直接 0 命中
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ES = path.join(__dirname, '..', 'bin', 'es.exe')

const defs = new Map()
const ctx = {
  inject(names, fn) {
    if (names.includes('tools')) fn({ effect: (r) => r(), tools: { register: (d) => (defs.set(d.name, d), () => {}) } })
    if (names.includes('systemPrompt')) fn({ systemPrompt: { section: () => {} } })
  },
}
apply(ctx, {})
const search = defs.get('everything_search')
const count = defs.get('everything_count')

function direct(args) {
  const raw = execFileSync(ES, [...args, '-get-result-count'], { encoding: 'utf8' }).replace(/^\uFEFF/, '').trim()
  return Number.parseInt(raw, 10)
}

const cases = [
  { label: '两词 AND', query: 'artbook_vol2-p214 !ext:txt', direct: ['artbook_vol2-p214', '!ext:txt'] },
  { label: 'ext: 过滤', query: 'artbook_vol2-p214 ext:jpg', direct: ['artbook_vol2-p214', 'ext:jpg'] },
  { label: 'path 函数 + 两词', query: 'path:D:\\Pictures artbook_vol2 front', direct: ['path:D:\\Pictures', 'artbook_vol2', 'front'] },
  // 插件把引号短语拆成单个含空格参数（ES 对含空格参数按短语处理）；直跑对照不要带字面引号字符
  { label: '引号短语', query: '"Code Nemesis"', direct: ['Code Nemesis'] },
  { label: '三词', query: 'artbook_vol2-p214 front official', direct: ['artbook_vol2-p214', 'front', 'official'] },
]

let failures = 0
for (const c of cases) {
  const expect = direct(c.direct)
  const got = (await count.execute({ query: c.query })).count
  const ok = expect === got && expect > 0
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${c.label.padEnd(16)} query=${JSON.stringify(c.query).padEnd(42)} 插件=${got} 直跑=${expect}`)
}

// 正则不分词（空格属于正则本身）
const regexGot = (await count.execute({ query: '^artbook_vol2-p214-front', regex: true })).count
const regexDirect = direct(['-regex', '^artbook_vol2-p214-front'])
console.log(`${regexGot === regexDirect ? 'PASS' : 'FAIL'}  ${'正则不分词'.padEnd(16)} query="^artbook_vol2-p214-front" 插件=${regexGot} 直跑=${regexDirect}`)
if (regexGot !== regexDirect) failures += 1

// 含空格的 -path
const p = await count.execute({ query: 'ext:mjs', path: 'D:\\ds work space\\everyting' })
const pDirect = direct(['-path', 'D:\\ds work space\\everyting', 'ext:mjs'])
console.log(`${p.count === pDirect && p.count > 0 ? 'PASS' : 'FAIL'}  ${'含空格 -path'.padEnd(16)} 插件=${p.count} 直跑=${pDirect}`)
if (p.count !== pDirect || p.count === 0) failures += 1

// 批量里同样成立
const multi = await search.execute({ queries: ['artbook_vol2-p214 !ext:txt', 'artbook_vol2-p214 ext:jpg'], maxResults: 2, fields: ['path'] })
const m1 = multi.groups[0].total
const m2 = multi.groups[1].total
const multiOk = m1 === direct(['artbook_vol2-p214', '!ext:txt']) && m2 === direct(['artbook_vol2-p214', 'ext:jpg'])
console.log(`${multiOk ? 'PASS' : 'FAIL'}  ${'批量内多词'.padEnd(16)} 组1=${m1} 组2=${m2}`)
if (!multiOk) failures += 1

console.log(`\n${failures === 0 ? '全部通过' : failures + ' 项失败'}`)
process.exit(failures === 0 ? 0 : 1)
