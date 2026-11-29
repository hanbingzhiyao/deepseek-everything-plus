// 批量查询自测：一次调用查多个模式，对比分三次调用的耗时与 token
import { apply } from '../index.js'

const defs = new Map()
const ctx = {
  inject(names, fn) {
    if (names.includes('tools')) fn({ effect: (r) => r(), tools: { register: (d) => (defs.set(d.name, d), () => {}) } })
    if (names.includes('systemPrompt')) fn({ systemPrompt: { section: () => {} } })
  },
}
apply(ctx, {})

const def = defs.get('everything_search')
const render = (v) => def.output.render({}, v)[0].text

// ---- 1. 批量：三个写法一次发
let t0 = Date.now()
const multi = await def.execute({
  queries: ['artbook_vol2-p214', 'artbook_vol2 -extension:txt', 'artbook_vol2-p214-front'],
  maxResults: 5,
  fields: ['path'],
})
const multiWall = Date.now() - t0
const multiText = render(multi)
console.log('===== 批量（1 次调用 / 3 组）=====')
console.log(multiText)
console.log(`\n[字段] 是否只有 path：${JSON.stringify(multi.groups[0].results[0])}`)
console.log(`[耗时] 三组并行总耗时 ${multiWall}ms；各组 ${multi.groups.map((g) => g.elapsedMs + 'ms').join(' / ')}`)

// ---- 2. 同样三组，分三次调用（模拟多轮）
t0 = Date.now()
const singles = []
for (const q of ['artbook_vol2-p214', 'artbook_vol2 -extension:txt', 'artbook_vol2-p214-front']) {
  singles.push(await def.execute({ query: q, maxResults: 5, fields: ['path'] }))
}
const singleWall = Date.now() - t0
const singleText = singles.map(render).join('\n')
console.log(`\n===== 分三次调用 =====`)
console.log(`总耗时 ${singleWall}ms（串行）`)
console.log(`字符数：批量 ${multiText.length} / 分开 ${singleText.length}`)
console.log(`\n[对比] 并行 ${multiWall}ms vs 串行 ${singleWall}ms，省 ${singleWall - multiWall}ms；且省 2 次模型往返（每次 1-3 秒）`)

// ---- 3. 异常组不影响其它组
const withBad = await def.execute({ queries: ['artbook_vol2-p214', ''], maxResults: 2, fields: ['path'] })
console.log(`\n===== 含空表达式的容错 =====`)
console.log(render(withBad))

// ---- 4. 单条仍走老路径（精确 total）
const one = await def.execute({ query: 'artbook_vol2-p214', maxResults: 5 })
console.log(`\n===== 单条（保持原有行为）=====`)
console.log(`kind=${one.kind} total=${one.total} shown=${one.shown}`)
