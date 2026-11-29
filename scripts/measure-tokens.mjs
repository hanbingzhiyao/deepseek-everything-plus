// 量化：紧凑输出 vs 结构化 JSON 的 token 成本差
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
const value = await def.execute({ query: 'ext:png', path: 'D:\\Pictures', maxResults: 40 })
const compact = def.output.render({}, value)[0].text

// 模拟竞品常见的结构化返回（字段名更啰嗦）
const json = JSON.stringify({
  query: value.query,
  total: value.total,
  results: value.results.map((r) => ({
    path: r.path,
    size: r.size,
    dateModified: r.modified,
  })),
})

const rows = value.results.length
console.log(`结果条数: ${rows}`)
console.log(`紧凑格式: ${compact.length} 字符  (${(compact.length / rows).toFixed(1)}/条)`)
console.log(`JSON 格式: ${json.length} 字符  (${(json.length / rows).toFixed(1)}/条)`)
console.log(`倍数: ${(json.length / compact.length).toFixed(2)}x`)
console.log(`估算 token（按 2.5 字符/token）: 紧凑 ${Math.round(compact.length / 2.5)} / JSON ${Math.round(json.length / 2.5)}`)
