// 工具契约自测（对齐 DSH 0.3 工具文档）：取消信号、只读并行声明、提示段注册
import assert from 'node:assert/strict'
import { apply } from '../index.js'

const defs = new Map()
const prompts = []
const ctx = {
  inject(names, fn) {
    if (names.includes('tools')) {
      fn({
        effect: (run) => run(),
        tools: { register: (d) => (defs.set(d.name, d), () => {}) },
      })
    }
    if (names.includes('systemPrompt')) {
      fn({
        effect: (run) => run(),
        systemPrompt: { section: (s) => (prompts.push(s), () => {}) },
      })
    }
  },
}

apply(ctx, { esPath: 'Z:\\no-such-es.exe', autoDownload: false })

assert.deepEqual([...defs.keys()].sort(), ['everything_count', 'everything_reveal', 'everything_search', 'everything_status'])

for (const name of ['everything_search', 'everything_count', 'everything_status']) {
  assert.equal(typeof defs.get(name).isConcurrencySafe, 'function', `${name} 应声明 isConcurrencySafe`)
  assert.equal(defs.get(name).isConcurrencySafe({ query: 'x' }), true)
}
assert.equal(defs.get('everything_reveal').isConcurrencySafe, undefined, 'reveal 不应声明并行安全')

assert.equal(prompts.length, 1, 'systemPrompt 应注册一节')
assert.equal(prompts[0].name, 'dsh-everything-plus')
assert.match(prompts[0].text, /Everything/)

const ac = new AbortController()
ac.abort()
await assert.rejects(
  () => defs.get('everything_search').execute({ query: 'ext:txt' }, { signal: ac.signal }),
  (error) => error.name === 'AbortError' || error.code === 'ABORT_ERR',
  'search 在预取消的 signal 下应抛 AbortError',
)
await assert.rejects(
  () => defs.get('everything_count').execute({ query: 'ext:txt' }, { signal: ac.signal }),
  (error) => error.name === 'AbortError' || error.code === 'ABORT_ERR',
  'count 在预取消的 signal 下应抛 AbortError',
)

// 未传 exec 时也应能正常进入（单测历史调用形状）
const noExec = await defs.get('everything_search').execute({ query: ' ' }).catch((e) => e)
assert.match(String(noExec.message), /query 或 queries 不能为空/)

console.log('CONTRACT PASS: isConcurrencySafe / AbortError / prompt section')
