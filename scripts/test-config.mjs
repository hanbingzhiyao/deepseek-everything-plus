// 验证通用化改造：status 字段、config.esPath 优先级、配置项生效
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

function boot(config) {
  const defs = new Map()
  const ctx = {
    inject(names, fn) {
      if (names.includes('tools')) fn({ effect: (r) => r(), tools: { register: (d) => (defs.set(d.name, d), () => {}) } })
      if (names.includes('systemPrompt')) fn({ systemPrompt: { section: () => {} } })
    },
  }
  apply(ctx, config)
  return defs
}

let pass = 0
let fail = 0
const check = (label, ok, extra = '') => {
  if (ok) {
    pass++
    console.log('PASS  ' + label + (extra ? '  ' + extra : ''))
  } else {
    fail++
    console.log('FAIL  ' + label + (extra ? '  ' + extra : ''))
  }
}

// 1) 默认配置
const defs = boot({})
const status = defs.get('everything_status')
const s1 = await status.execute({})
check('status 报 platform', s1.platform === process.platform, s1.platform)
check('status 报 supported', s1.supported === true)
check('status 报 esSource=bundled', s1.esSource === 'bundled', String(s1.esSource))
check('status 报 config.defaultLimit', s1.config.defaultLimit === 40, String(s1.config.defaultLimit))
check('status 报 cacheDir', typeof s1.config.cacheDir === 'string' && s1.config.cacheDir.length > 0, s1.config.cacheDir)
check('status 索引卷非空', Array.isArray(s1.volumes) && s1.volumes.length > 0, s1.volumes.join(' '))

// 2) config.esPath 优先于包内 bin
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'es-config-'))
const customEs = path.join(tempDir, 'my-es.exe')
fs.copyFileSync(path.join(import.meta.dirname, '..', 'bin', 'es.exe'), customEs)
const defs2 = boot({ esPath: customEs, defaultLimit: 7, timeoutMs: 9000 })
const s2 = await defs2.get('everything_status').execute({})
check('config.esPath 被采用（esSource）', s2.esSource === 'config.esPath', String(s2.esSource))
check('config.esPath 路径正确', s2.esPath === customEs, String(s2.esPath))
check('config.defaultLimit 生效', s2.config.defaultLimit === 7, String(s2.config.defaultLimit))
check('config.timeoutMs 生效', s2.config.timeoutMs === 9000, String(s2.config.timeoutMs))
const v2 = await defs2.get('everything_search').execute({ query: 'artbook_vol2-p214 ext:jpg', maxResults: 2 })
check('换 es 后仍能查询', v2.shown > 0, 'shown=' + v2.shown)

// 3) defaultLimit 影响 maxResults 缺省值
const v3 = await defs2.get('everything_search').execute({ query: 'artbook_vol2-p214' })
check('maxResults 缺省跟随 defaultLimit=7', v3.shown === 7, 'shown=' + v3.shown)

// 4) 非法配置被夹到合法区间
const defs4 = boot({ defaultLimit: 99999, timeoutMs: 1 })
const s4 = await defs4.get('everything_status').execute({})
check('defaultLimit 夹到 500', s4.config.defaultLimit === 500, String(s4.config.defaultLimit))
check('timeoutMs 夹到 1000', s4.config.timeoutMs === 1000, String(s4.config.timeoutMs))

fs.rmSync(tempDir, { recursive: true, force: true })

console.log(`\n${fail === 0 ? '全部通过' : '有失败'}：${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
