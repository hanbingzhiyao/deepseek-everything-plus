// 本地验证：不依赖 DSH 运行时，模拟 ctx 后直接调工具。
import { apply } from '../index.js'

const defs = new Map()
const prompts = []

const ctx = {
  inject(names, fn) {
    if (names.includes('tools')) {
      fn({
        effect: (run) => run(),
        tools: {
          register(definition) {
            defs.set(definition.name, definition)
            return () => {}
          },
        },
      })
    }
    if (names.includes('systemPrompt')) {
      fn({ systemPrompt: { section: (s) => prompts.push(s) } })
    }
  },
}

apply(ctx, {})

const call = async (name, args) => {
  const def = defs.get(name)
  if (!def) throw new Error(`missing tool ${name}`)
  const value = await def.execute(args)
  return { value, text: def.output.render(args, value)[0].text }
}

const show = (title, { value, text }) => {
  console.log(`\n===== ${title} =====`)
  console.log(text)
  console.log('--- json ---')
  console.log(JSON.stringify(value, null, 2).slice(0, 500))
}

console.log('tools:', [...defs.keys()].join(', '))
console.log('prompt sections:', prompts.map((p) => p.name).join(', '))

show('status', await call('everything_status', {}))
show('search exe', await call('everything_search', { query: 'ext:exe', path: 'P:\\everything', maxResults: 5 }))
show('search truncated', await call('everything_search', { query: 'ext:ts', maxResults: 3 }))
show('search folders', await call('everything_search', { query: 'dsh', kind: 'folders', maxResults: 3, sort: 'path' }))
show('search regex', await call('everything_search', { query: '^hook.*\\.ts$', regex: true, maxResults: 3 }))
show('search empty', await call('everything_search', { query: 'zzz_no_such_thing_xyz', maxResults: 3 }))
show('count with size', await call('everything_count', { query: 'ext:json', path: 'P:\\dsh', withSize: true }))
show('count plain', await call('everything_count', { query: 'ext:exe', path: 'P:\\everything' }))
show('search chinese', await call('everything_search', { query: '图吧', maxResults: 3 }))
