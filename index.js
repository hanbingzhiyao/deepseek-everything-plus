// DSH Everything 搜索插件 — Host 入口
// 把 voidtools Everything 的 NTFS 索引接成 agent 可直接调用的工具（everything_search 等）。
// 不依赖网络、不依赖 Everything 的 HTTP/ETP 服务：通过官方命令行 es.exe 走 IPC 查询。
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const name = 'dsh-everything-plus'
export const inject = ['tools']

const DEFAULT_LIMIT = 40
// 一次查多个模式时，每份默认给少一点：多组的用途是「快速扫几种可能性」，不是全量
const MULTI_DEFAULT_LIMIT = 20
const MAX_QUERIES = 10
const MAX_LIMIT = 500
// 翻页深度上限：再深就该收窄查询，而不是把 -n 撑大
const MAX_OFFSET = 10000
const DEFAULT_TIMEOUT = 20000
const FIELDS = new Set(['path', 'name', 'dir', 'size', 'modified'])

// 随包携带的 es.exe 版本（voidtools ES，MIT）；下载兜底时用同一份校验值
const ES_VERSION = '1.1.1.40'
const ES_DOWNLOAD_URL = 'https://www.voidtools.com/ES-1.1.1.40.x86.zip'
const ES_X86_SHA256 = '871B0F2E9E612219B9CCEB3EAFA3D894A0E64E27998747DFD6F9589639DC66F5'

const IS_WINDOWS = process.platform === 'win32'

const DEFAULT_CONFIG = Object.freeze({
  esPath: '',
  defaultLimit: DEFAULT_LIMIT,
  timeoutMs: DEFAULT_TIMEOUT,
  cacheDir: '',
  autoDownload: true,
})

/** 每次 apply 都从默认值重新归一化配置：不同实例互不影响，省略配置即回默认。 */
function normalizeConfig(config) {
  const raw = config && typeof config === 'object' ? config : {}
  const out = { ...DEFAULT_CONFIG }
  if (typeof raw.esPath === 'string' && raw.esPath.trim()) out.esPath = raw.esPath.trim()
  if (raw.defaultLimit !== undefined) out.defaultLimit = clampInt(raw.defaultLimit, 1, MAX_LIMIT, DEFAULT_LIMIT)
  if (raw.timeoutMs !== undefined) out.timeoutMs = clampInt(raw.timeoutMs, 1000, 600000, DEFAULT_TIMEOUT)
  if (typeof raw.cacheDir === 'string' && raw.cacheDir.trim()) out.cacheDir = raw.cacheDir.trim()
  if (raw.autoDownload !== undefined) out.autoDownload = Boolean(raw.autoDownload)
  return out
}

const SORTS = new Set(['name', 'path', 'size', 'extension', 'date-created', 'date-modified', 'date-accessed', 'date-recently-changed', 'run-count'])

/** 一个插件实例的全部可变状态（settings / es 路径缓存 / 校验记忆 / 下载任务）。 */
function createState(config) {
  return {
    settings: normalizeConfig(config),
    esCache: null,
    verified: null,
    downloads: new Map(),
  }
}

function cacheDirFor(state) {
  if (state.settings.cacheDir) return state.settings.cacheDir
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  return path.join(base, 'dsh-everything')
}

// ---------------------------------------------------------------- es.exe 定位

function esCandidates(state) {
  const list = []
  if (state.settings.esPath) list.push(state.settings.esPath)
  if (process.env.DSH_EVERYTHING_ES) list.push(process.env.DSH_EVERYTHING_ES)
  if (__dirname) list.push(path.join(__dirname, 'bin', 'es.exe'))
  list.push(path.join(cacheDirFor(state), 'es.exe'))
  list.push('C:\\Program Files\\Everything\\es.exe')
  list.push('C:\\Program Files (x86)\\Everything\\es.exe')
  list.push(path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Everything', 'es.exe'))
  return list
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase()
}

function isManagedCache(state, file) {
  return path.resolve(file) === path.resolve(path.join(cacheDirFor(state), 'es.exe'))
}

/** 自动管理的缓存必须 SHA-256 与固定值一致才采用；按 (路径, mtime, size) 记忆，变了才重算。 */
function verifyManaged(state, file) {
  try {
    const st = fs.statSync(file)
    const seen = state.verified
    if (seen && seen.path === file && seen.mtimeMs === st.mtimeMs && seen.size === st.size) return true
    if (sha256File(file) !== ES_X86_SHA256) return false
    state.verified = { path: file, mtimeMs: st.mtimeMs, size: st.size }
    return true
  } catch {
    return false
  }
}

function resolveEs(state) {
  if (state.esCache) {
    try {
      const st = fs.statSync(state.esCache)
      if (st.isFile() && (!isManagedCache(state, state.esCache) || verifyManaged(state, state.esCache))) {
        return state.esCache
      }
    } catch {
      /* 缓存失效，继续找 */
    }
    state.esCache = null
  }
  for (const candidate of esCandidates(state)) {
    try {
      if (!candidate) continue
      const st = fs.statSync(candidate)
      if (!st.isFile()) continue
      if (isManagedCache(state, candidate) && !verifyManaged(state, candidate)) continue
      state.esCache = candidate
      return candidate
    } catch {
      /* 继续找下一个 */
    }
  }
  return null
}

// ------------------------------------------------------------ es.exe 自动安装
// 本机没装 es.exe 时从 voidtools 官方下载，按固定 SHA256 校验后才使用。

function downloadFile(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https:') ? https : http
    const req = client.get(url, { timeout: 60000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume()
        if (redirects >= 5) return reject(new Error('下载重定向次数过多'))
        return resolve(downloadFile(new URL(res.headers.location, url).href, dest, redirects + 1))
      }
      if (res.statusCode !== 200) {
        res.resume()
        return reject(new Error('下载失败 HTTP ' + res.statusCode))
      }
      const out = fs.createWriteStream(dest)
      res.pipe(out)
      out.on('finish', () => out.close(() => resolve(dest)))
      out.on('error', reject)
      res.on('error', reject)
    })
    req.on('timeout', () => req.destroy(new Error('下载超时')))
    req.on('error', reject)
  })
}

async function extractEs(zipPath, dir) {
  const target = path.join(dir, 'es.exe')
  try {
    await execFileAsync('tar', ['-xf', zipPath, '-C', dir, 'es.exe'], { timeout: 60000 })
    if (fs.existsSync(target)) return target
  } catch {
    /* 退回 PowerShell */
  }
  await execFileAsync(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${dir.replace(/'/g, "''")}' -Force`],
    { timeout: 120000 },
  )
  return target
}

/** 安装缓存的 es.exe：下载/解压到系统临时目录 → 校验 → 原子替换；失败不破坏已有版本。 */
async function installEs(state) {
  const dir = cacheDirFor(state)
  const target = path.join(dir, 'es.exe')
  const key = `${path.resolve(target)}@${ES_VERSION}`
  const running = state.downloads.get(key)
  if (running) return running

  const job = (async () => {
    fs.mkdirSync(dir, { recursive: true })
    if (fs.existsSync(target) && verifyManaged(state, target)) {
      state.esCache = target
      return target
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-everything-dl-'))
    try {
      const zipPath = path.join(tmp, 'ES-' + ES_VERSION + '.x86.zip')
      await downloadFile(ES_DOWNLOAD_URL, zipPath)
      const extracted = await extractEs(zipPath, tmp)
      if (!fs.existsSync(extracted)) throw new Error('解压后没有找到 es.exe')
      const got = sha256File(extracted)
      if (got !== ES_X86_SHA256) {
        throw new Error('下载的 es.exe 校验不通过（' + got.slice(0, 16) + '…），已丢弃')
      }
      const staging = path.join(dir, `es.exe.${process.pid}.${Date.now().toString(36)}.tmp`)
      fs.copyFileSync(extracted, staging)
      try {
        if (sha256File(staging) !== ES_X86_SHA256) throw new Error('写入缓存的 es.exe 校验不通过，已丢弃')
        fs.renameSync(staging, target)
      } catch (error) {
        try { fs.unlinkSync(staging) } catch { /* 忽略 */ }
        throw error
      }
      const st = fs.statSync(target)
      state.verified = { path: target, mtimeMs: st.mtimeMs, size: st.size }
      state.esCache = target
      return target
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* 忽略 */ }
    }
  })()

  state.downloads.set(key, job)
  try {
    return await job
  } finally {
    state.downloads.delete(key)
  }
}

async function ensureEs(state) {
  const found = resolveEs(state)
  if (found) return found
  if (!IS_WINDOWS) {
    throw new Error('Everything 只有 Windows 版（它索引的是 NTFS 卷）。当前系统是 ' + process.platform + '，这个插件用不上；非 Windows 上找文件请用 glob / grep 工具。')
  }
  if (!state.settings.autoDownload) {
    throw new Error('找不到 es.exe，且 autoDownload 已关闭。请安装 Everything 官方命令行工具（voidtools.com/downloads 里的 ES），或把 esPath 配成 es.exe 的完整路径，或设置环境变量 DSH_EVERYTHING_ES。')
  }
  try {
    return await installEs(state)
  } catch (error) {
    throw new Error(
      '找不到 es.exe，自动下载也失败了（' + (error && error.message ? error.message : String(error)) + '）。' +
        '可以手动下载 https://www.voidtools.com/downloads/ 里的 ES 命令行工具，解压后把 esPath 配成 es.exe 的完整路径，或设置环境变量 DSH_EVERYTHING_ES。',
    )
  }
}

function explainNotInstalled() {
  return '这台机器上没检测到 Everything（索引服务）在运行。Everything 需要单独安装并保持后台驻留：https://www.voidtools.com/downloads/ ，装好后第一次运行它会建立索引。'
}

// ---------------------------------------------------------------- 执行

function explainFailure(error, timeoutMs) {
  const raw = [error && error.stderr ? String(error.stderr) : '', error && error.message ? String(error.message) : '']
    .filter(Boolean)
    .join(' ')
  if (/IPC window not found|Please make sure Everything is running|Error 8:/i.test(raw)) {
    return 'Everything 没有运行（或没在后台驻留），es.exe 连不上索引。请先启动 Everything（开始菜单里的 Everything，或 Everything.exe）并确认托盘图标在，再重试。'
  }
  if (/timed out|ETIMEDOUT|killed|SIGTERM/i.test(raw)) {
    return `es.exe 超过 ${timeoutMs} 毫秒未返回，Everything 可能在重建索引；稍后重试或缩小查询范围。`
  }
  if (/Error 6:|Unknown switch/i.test(raw)) {
    return `es.exe 不支持本次参数组合：${raw.slice(0, 300)}`
  }
  return raw.slice(0, 500) || 'es.exe 执行失败'
}

/** DSH 的工具调用取消（exec.signal）会让 execFile/spawn 抛 AbortError；保持原样冒泡，框架会分类成 ABORTED。 */
function isAbortError(error) {
  return Boolean(error) && (error.name === 'AbortError' || error.code === 'ABORT_ERR' || error.code === 'ERR_CANCELED')
}

/** 跑一次性动作命令（-version / -get-result-count 等），返回 stdout 纯文本。 */
async function runEsText(state, args, timeoutMs, signal) {
  signal?.throwIfAborted?.()
  const es = await ensureEs(state)
  const limit = clampInt(timeoutMs, 1000, 600000, state.settings.timeoutMs)
  try {
    const { stdout } = await execFileAsync(es, args, {
      timeout: limit,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      encoding: 'utf8',
      signal,
    })
    return String(stdout || '').replace(/^\uFEFF/, '').trim()
  } catch (error) {
    if (isAbortError(error)) throw error
    throw new Error(explainFailure(error, limit))
  }
}

/** 跑搜索并把结果导出成 UTF-8 CSV，返回 CSV 文本。导出文件没生成要当失败，不能当空结果。 */
async function runEsCsv(state, searchArgs, timeoutMs, signal) {
  signal?.throwIfAborted?.()
  const es = await ensureEs(state)
  const limit = clampInt(timeoutMs, 1000, 600000, state.settings.timeoutMs)
  const stamp = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const file = path.join(os.tmpdir(), `dsh-everything-${stamp}.csv`)
  try {
    await execFileAsync(es, [...searchArgs, '-export-csv', file, '-utf8-bom'], {
      timeout: limit,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
      encoding: 'buffer',
      signal,
    })
    if (!fs.existsSync(file)) throw new Error('es.exe 执行完成但没有生成结果导出文件')
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  } catch (error) {
    if (isAbortError(error)) throw error
    throw new Error(explainFailure(error, limit))
  } finally {
    try {
      fs.unlinkSync(file)
    } catch {
      /* 临时文件清理失败不影响结果 */
    }
  }
}

// ---------------------------------------------------------------- CSV

function parseCsvLine(line) {
  const cells = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"'
          i += 1
        } else {
          quoted = false
        }
      } else {
        cur += ch
      }
    } else if (ch === '"') {
      quoted = true
    } else if (ch === ',') {
      cells.push(cur)
      cur = ''
    } else {
      cur += ch
    }
  }
  cells.push(cur)
  return cells
}

function parseCsv(text) {
  const lines = String(text).split(/\r?\n/).filter((line) => line.length > 0)
  if (!lines.length) return { header: [], rows: [] }
  const header = parseCsvLine(lines.shift())
  const rows = []
  for (let i = 0; i < lines.length; i += 1) {
    const cells = parseCsvLine(lines[i])
    if (cells.length !== header.length) {
      throw new Error(`CSV 解析失败：第 ${i + 2} 行有 ${cells.length} 列，表头 ${header.length} 列`)
    }
    rows.push(cells)
  }
  return { header, rows }
}

function columnIndex(header, patterns, fallback) {
  for (const pattern of patterns) {
    const idx = header.findIndex((h) => pattern.test(h))
    if (idx >= 0) return idx
  }
  return fallback
}

function formatSize(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n < 0) return ''
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = n / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

function formatTime(iso) {
  const text = String(iso || '').trim()
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(text)
  if (match) return `${match[1]} ${match[2]}`
  return text
}

// ---------------------------------------------------------------- 查询构造

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function clampOffset(value) {
  if (value === undefined || value === null || value === '') return 0
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) throw new Error('offset 必须是 ≥ 0 的整数')
  const v = Math.trunc(n)
  if (v > MAX_OFFSET) {
    throw new Error(`offset 不能超过 ${MAX_OFFSET}；请用更具体的 query 或 path 缩小范围再翻页`)
  }
  return v
}

/**
 * 按空白拆词，但保护用户写的引号短语（Everything 里短语要作为含空格的单个参数）。
 * 引号只作分组：从词里剥掉，引号内空格保留（`"red blue"` → `red blue`）。
 */
function splitTerms(text) {
  const terms = []
  let cur = ''
  let inQuote = false
  for (const ch of String(text)) {
    if (ch === '"') {
      inQuote = !inQuote
      continue
    }
    if (!inQuote && /\s/.test(ch)) {
      if (cur) terms.push(cur)
      cur = ''
      continue
    }
    cur += ch
  }
  if (inQuote) throw new Error('查询里的双引号没有闭合')
  if (cur) terms.push(cur)
  return terms
}

// 正文检索运算符：默认只按文件名/路径/元数据匹配，除非显式 contentSearch:true
const CONTENT_TERM_RE = /(?:^|[()])(?:utf8)?content:/i

/** 构造筛选参数（path / kind / 匹配开关 / 搜索词），搜索与计数共用同一套，避免计数和结果口径不一致。 */
function buildFilters(state, args) {
  const query = String(args.query ?? '').trim()
  const scopedPath = args.path ? String(args.path) : ''
  if (!query && !scopedPath) throw new Error('query 不能为空（至少要给搜索词，或用 path 限定目录）')

  const switches = []
  if (scopedPath) switches.push('-path', scopedPath)

  const kind = String(args.kind || '').toLowerCase()
  if (kind === 'files' || args.filesOnly) switches.push('/a-d')
  else if (kind === 'folders' || args.foldersOnly) switches.push('/ad')

  if (args.matchPath) switches.push('-match-path')
  if (args.matchCase) switches.push('-case')
  if (args.wholeWord) switches.push('-whole-word')

  const sort = String(args.sort || '').toLowerCase()
  if (sort && !SORTS.has(sort)) {
    throw new Error(`不支持的 sort：${args.sort}（可用：${[...SORTS].join(' / ')}）`)
  }

  const filters = [...switches]
  const contentAllowed = args.contentSearch === true

  if (args.regex) {
    filters.push('-regex')
    if (query) {
      // 正则以 - 或 / 开头会被 es.exe 当开关；包一层非捕获组规避
      filters.push(/^[-/]/.test(query) ? `(?:${query})` : query)
    }
  } else if (query) {
    for (const term of splitTerms(query)) {
      if (!contentAllowed && CONTENT_TERM_RE.test(term)) {
        throw new Error('默认只按文件名/路径/元数据搜索；要搜正文请在参数里加 contentSearch: true（由 Everything 读正文，可能显著变慢）')
      }
      if (term.startsWith('/')) {
        throw new Error(`以 / 开头的词会被 es.exe 当开关：${term}；请去掉开头的 /，或用 path 参数限定目录，或改用 regex: true`)
      }
      if (term.startsWith('-')) {
        // es.exe 会把 - 开头的参数当开关（Error 6: Unknown switch）；用 Everything 的 wfn 通配函数做字面匹配
        filters.push(`wfn:*${term}*`)
        continue
      }
      filters.push(term)
    }
  }

  return { filters, query, scopedPath, sort }
}

// ---------------------------------------------------------------- 工具实现

/** 解析要回传的字段子集；返回 null 表示全字段。path 永远保留，否则结果没法直接用。 */
function parseFields(args) {
  const raw = Array.isArray(args.fields) ? args.fields : []
  const wanted = raw.map((f) => String(f).toLowerCase()).filter((f) => FIELDS.has(f))
  if (!wanted.length) return null
  return new Set(['path', ...wanted])
}

function pickFields(item, fieldSet) {
  if (!fieldSet) return item
  const out = {}
  for (const key of fieldSet) out[key] = item[key] === undefined ? null : item[key]
  return out
}

/** 把 queries / query / path 归一成 { mode, list }。queries 给了就固定走多组结构（哪怕只有一组）。 */
function takeQueries(args) {
  if (args.queries !== undefined && args.queries !== null) {
    if (!Array.isArray(args.queries)) throw new Error('queries 必须是字符串数组')
    const list = args.queries.map((q) => String(q === null || q === undefined ? '' : q).trim()).filter((q) => q.length > 0)
    if (!list.length) throw new Error('queries 不能为空（至少一条非空表达式）')
    if (list.length > MAX_QUERIES) {
      throw new Error(`queries 最多 ${MAX_QUERIES} 条（收到 ${list.length} 条）；请合并写法或分多次调用`)
    }
    return { mode: 'multi', list }
  }
  const single = String(args.query ?? '').trim()
  if (single) return { mode: 'single', list: [single] }
  if (args.path) return { mode: 'single', list: [''] }
  throw new Error('query 或 queries 不能为空（至少要给搜索词，或用 path 限定目录）')
}

/** 跑一条查询（单组与批量共用），返回该组的原始结果。 */
async function searchOnce(state, args, query, limit, fieldSet, signal) {
  const started = Date.now()
  const { filters, scopedPath } = buildFilters(state, { ...args, query })
  const offset = clampOffset(args.offset)
  const sort = String(args.sort || '').toLowerCase()

  // 取数：-n 必须是 offset + 页长 + 1（多取一条判断后面还有没有），-viewport-* 负责只显示本页
  const display = [
    '-n', String(offset + limit + 1),
    '-viewport-offset', String(offset),
    '-viewport-count', String(limit + 1),
  ]
  if (sort) {
    display.push('-sort', sort)
    if (args.descending) display.push('-sort-descending')
  }
  display.push(...filters, '-size', '-date-modified', '-date-format', '1')

  const csv = await runEsCsv(state, display, args.timeoutMs, signal)
  const { header, rows } = parseCsv(csv)

  let results = []
  if (header.length) {
    const pathIdx = columnIndex(header, [/filename/i, /^path$/i, /^name$/i], -1)
    if (pathIdx < 0) throw new Error('CSV 表头不符合预期（缺文件名列）：' + header.join(', '))
    const sizeIdx = columnIndex(header, [/^size$/i], -1)
    const dateIdx = columnIndex(header, [/date modified/i, /^date/i], -1)
    results = rows.map((cells) => {
      const full = cells[pathIdx] || ''
      const dir = path.dirname(full)
      const sizeText = sizeIdx >= 0 ? String(cells[sizeIdx] || '').replace(/,/g, '').trim() : ''
      const sizeNum = /^\d+$/.test(sizeText) ? Number(sizeText) : null
      return pickFields({
        path: full,
        name: path.basename(full),
        dir: dir === '.' ? '' : dir,
        size: sizeNum,
        modified: dateIdx >= 0 ? formatTime(cells[dateIdx]) || null : null,
      }, fieldSet)
    })
  }

  const hasMore = results.length > limit
  const page = hasMore ? results.slice(0, limit) : results

  let total = null
  if (args.countWhenTruncated !== false) {
    if (hasMore || (offset > 0 && page.length === 0)) {
      // 这一页没装满 / 还是空页：无法直接推断总数，单独查一次
      try {
        const raw = await runEsText(state, [...filters, '-get-result-count'], args.timeoutMs, signal)
        const n = Number.parseInt(raw, 10)
        if (Number.isFinite(n)) total = n
      } catch (error) {
        if (isAbortError(error)) throw error
        /* 统计失败不影响结果 */
      }
    } else {
      total = offset + page.length
    }
  }

  return {
    query,
    scope: scopedPath || null,
    total,
    shown: page.length,
    truncated: hasMore,
    offset,
    elapsedMs: Date.now() - started,
    results: page,
  }
}

async function search(state, args = {}, exec = {}) {
  const started = Date.now()
  const signal = exec?.signal
  const fieldSet = parseFields(args)
  const { mode, list } = takeQueries(args)

  // 多模式：一轮调用并行查多种可能，省掉多次往返
  if (mode === 'multi') {
    const limit = clampInt(args.maxResults ?? args.limit, 1, MAX_LIMIT, MULTI_DEFAULT_LIMIT)
    const groups = await Promise.all(list.map(async (query) => {
      try {
        return await searchOnce(state, args, query, limit, fieldSet, signal)
      } catch (error) {
        if (isAbortError(error)) throw error
        return { query, error: String((error && error.message) || error), total: null, shown: 0, truncated: false, offset: 0, elapsedMs: 0, results: [] }
      }
    }))
    return {
      kind: 'search-multi',
      groupCount: groups.length,
      elapsedMs: Date.now() - started,
      groups,
    }
  }

  const limit = clampInt(args.maxResults ?? args.limit, 1, MAX_LIMIT, state.settings.defaultLimit)
  const single = await searchOnce(state, args, list[0], limit, fieldSet, signal)
  return { kind: 'search', elapsedMs: Date.now() - started, ...single }
}

async function countOnce(state, args, query, signal) {
  const started = Date.now()
  const { filters, scopedPath } = buildFilters(state, { ...args, query })
  const countRaw = await runEsText(state, [...filters, '-get-result-count'], args.timeoutMs, signal)
  const n = Number.parseInt(countRaw, 10)
  let totalSize = null
  if (args.withSize) {
    try {
      const sizeRaw = await runEsText(state, [...filters, '-get-total-size'], args.timeoutMs, signal)
      const clean = sizeRaw.replace(/,/g, '').trim()
      // 纯数字 = 字节数；否则原样保留（如 "12.3 GB"）
      totalSize = /^\d+$/.test(clean) ? Number(clean) : sizeRaw
    } catch (error) {
      if (isAbortError(error)) throw error
      /* 忽略 */
    }
  }
  return {
    query,
    scope: scopedPath || null,
    count: Number.isFinite(n) ? n : null,
    totalSize,
    raw: Number.isFinite(n) ? null : String(countRaw ?? ''),
    elapsedMs: Date.now() - started,
  }
}

async function count(state, args = {}, exec = {}) {
  const started = Date.now()
  const signal = exec?.signal
  const { mode, list } = takeQueries(args)
  if (mode === 'multi') {
    const groups = await Promise.all(list.map(async (query) => {
      try {
        return await countOnce(state, args, query, signal)
      } catch (error) {
        if (isAbortError(error)) throw error
        return { query, error: String((error && error.message) || error), count: null, totalSize: null, elapsedMs: 0 }
      }
    }))
    return { kind: 'count-multi', groupCount: groups.length, elapsedMs: Date.now() - started, groups }
  }
  const single = await countOnce(state, args, list[0], signal)
  return { kind: 'count', ...single }
}

function describeEsSource(state, es) {
  if (state.settings.esPath && es === state.settings.esPath) return 'config.esPath'
  if (process.env.DSH_EVERYTHING_ES && es === process.env.DSH_EVERYTHING_ES) return 'env:DSH_EVERYTHING_ES'
  if (__dirname && es === path.join(__dirname, 'bin', 'es.exe')) return 'bundled'
  if (es === path.join(cacheDirFor(state), 'es.exe')) return 'downloaded'
  return 'system'
}

async function status(state, exec = {}) {
  const signal = exec?.signal
  const es = resolveEs(state)
  const report = {
    kind: 'status',
    platform: process.platform,
    supported: IS_WINDOWS,
    esPath: es || null,
    esSource: es ? describeEsSource(state, es) : null,
    esVersion: null,
    everythingVersion: null,
    running: false,
    volumes: [],
    config: {
      esPath: state.settings.esPath || null,
      defaultLimit: state.settings.defaultLimit,
      timeoutMs: state.settings.timeoutMs,
      cacheDir: cacheDirFor(state),
      autoDownload: state.settings.autoDownload,
    },
    error: null,
    hint: null,
  }
  if (!IS_WINDOWS) {
    report.error = 'Everything 只在 Windows 上运行'
    report.hint = '当前系统是 ' + process.platform + '，这个插件用不上；找文件请直接用 glob / grep 工具。'
    return report
  }
  if (!es) {
    report.error = '没有找到 es.exe'
    report.hint = state.settings.autoDownload
      ? '第一次调用搜索会自动从 voidtools 下载 es.exe（约 110KB，校验 SHA256 后使用）。也可以把 esPath 配成已有的 es.exe。'
      : 'autoDownload 已关闭；请把 esPath 配成 es.exe 的完整路径，或设置环境变量 DSH_EVERYTHING_ES。'
    return report
  }
  try {
    report.esVersion = await runEsText(state, ['-version'], 8000, signal)
  } catch (error) {
    if (isAbortError(error)) throw error
    report.error = String(error.message || error)
  }
  try {
    report.everythingVersion = await runEsText(state, ['-get-everything-version'], 8000, signal)
    report.running = true
  } catch (error) {
    if (isAbortError(error)) throw error
    report.running = false
    if (!report.error) report.error = String(error.message || error)
    report.hint = explainNotInstalled()
  }
  try {
    const ini = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Everything', 'Everything.ini')
    const text = fs.readFileSync(ini, 'utf8')
    const line = /^ntfs_volume_paths=(.*)$/m.exec(text)
    if (line && line[1]) {
      report.volumes = line[1].split(',').map((v) => v.replace(/^"|"$/g, '').trim()).filter(Boolean)
    }
  } catch {
    /* ini 读不到不影响状态 */
  }
  return report
}

async function reveal(state, args = {}, exec = {}) {
  const target = String(args.path || '').trim()
  if (!target) throw new Error('path 不能为空')
  if (!path.isAbsolute(target)) throw new Error(`只接受绝对路径：${target}`)
  if (!fs.existsSync(target)) throw new Error(`路径不存在：${target}`)
  const signal = exec?.signal
  signal?.throwIfAborted?.()
  const { spawn } = await import('node:child_process')
  await new Promise((resolve, reject) => {
    const child = spawn('explorer.exe', [`/select,${target}`], { stdio: 'ignore', windowsHide: false, signal })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
  return { kind: 'reveal', path: target, requested: true }
}

// ---------------------------------------------------------------- 渲染

function renderSearch(value) {
  const head = `# ${value.shown}${value.total !== null && value.total !== undefined ? `/${value.total}` : ''} 条 · ${value.elapsedMs}ms · query=${JSON.stringify(value.query)}${value.scope ? ` · path=${value.scope}` : ''}`
  if (!value.results.length) {
    const hint = (value.offset || 0) > 0
      ? '（本页没有结果：offset 超出命中数，或查询本就无结果；用 offset=0 重看第一页）'
      : '（无结果：检查拼写或放宽 path / kind；Everything 用空格表示 AND，别写 AND/OR；排除用 !ext:xxx 而不是 -ext:xxx）'
    return `${head}\n${hint}`
  }
  const lines = value.results.map((item, i) => {
    const meta = [item.size !== undefined && item.size !== null ? formatSize(item.size) : '', item.modified || ''].filter(Boolean).join('  ')
    return `${String(i + 1 + (value.offset || 0)).padStart(2)}  ${item.path}${meta ? `  ${meta}` : ''}`
  })
  const nextOffset = value.shown + (value.offset || 0)
  let tail = ''
  if (value.total !== null && value.total !== undefined) {
    if (value.total > nextOffset) tail = `\n…另有 ${value.total - nextOffset} 条，用 offset=${nextOffset} 翻页`
  } else if (value.truncated) {
    tail = `\n…还有更多（未取总数），用 offset=${nextOffset} 翻页`
  }
  return `${head}\n${lines.join('\n')}${tail}`
}

function renderSearchMulti(value) {
  const head = `# ${value.groupCount} 组 · ${value.elapsedMs}ms（并行）`
  const blocks = value.groups.map((group) => {
    const label = group.query ? JSON.stringify(group.query) : '(仅 path)'
    if (group.error) return `▸ ${label}  失败：${group.error}`
    const totalText = group.total !== null && group.total !== undefined ? `${group.shown}/${group.total}` : `≥${group.shown}`
    const title = `▸ ${label}  ${totalText} 条 · ${group.elapsedMs}ms`
    if (!group.results.length) {
      const hint = (group.offset || 0) > 0 ? '（本页没有结果：offset 超出命中数）' : '（无结果：空格=AND；排除用 !ext:xxx，没有 AND/OR 关键字）'
      return `${title}\n  ${hint}`
    }
    const lines = group.results.map((item, i) => {
      const meta = [item.size !== undefined && item.size !== null ? formatSize(item.size) : '', item.modified || ''].filter(Boolean).join('  ')
      return `  ${String(i + 1 + (group.offset || 0)).padStart(2)}  ${item.path}${meta ? `  ${meta}` : ''}`
    })
    const nextOffset = group.shown + (group.offset || 0)
    if (group.total !== null && group.total !== undefined && group.total > nextOffset) {
      lines.push(`  …另有 ${group.total - nextOffset} 条，用 offset=${nextOffset} 翻页`)
    } else if (group.truncated) {
      lines.push(`  …还有更多（未取总数），用 offset=${nextOffset} 翻页`)
    }
    return [title, ...lines].join('\n')
  })
  return [head, ...blocks].join('\n')
}

function renderValue(value) {
  if (!value || typeof value !== 'object') return String(value)
  if (value.kind === 'search') return renderSearch(value)
  if (value.kind === 'search-multi') return renderSearchMulti(value)
  if (value.kind === 'count') {
    const parts = [`${value.count ?? '?'} 条命中`, `query=${JSON.stringify(value.query)}`]
    if (value.scope) parts.push(`path=${value.scope}`)
    if (value.totalSize !== null && value.totalSize !== undefined) parts.push(`合计 ${formatSize(value.totalSize) || value.totalSize}`)
    return parts.join(' · ')
  }
  if (value.kind === 'count-multi') {
    const head = `# ${value.groupCount} 组 · ${value.elapsedMs}ms（并行）`
    const blocks = value.groups.map((group) => {
      const label = group.query ? JSON.stringify(group.query) : '(仅 path)'
      if (group.error) return `▸ ${label}  失败：${group.error}`
      const parts = [`▸ ${label}  ${group.count ?? '?'} 条命中`]
      if (group.scope) parts.push(`path=${group.scope}`)
      if (group.totalSize !== null && group.totalSize !== undefined) parts.push(`合计 ${formatSize(group.totalSize) || group.totalSize}`)
      return parts.join(' · ')
    })
    return [head, ...blocks].join('\n')
  }
  if (value.kind === 'status') {
    if (value.supported === false) {
      return `Everything 只在 Windows 上运行（当前 ${value.platform}）。找文件请直接用 glob / grep 工具。`
    }
    const lines = [
      `Everything：${value.running ? `运行中（${value.everythingVersion}）` : '未运行或连不上'}`,
      `es.exe：${value.esPath || '未找到'}${value.esVersion ? `（${value.esVersion}）` : ''}${value.esSource ? ` · 来源 ${value.esSource}` : ''}`,
    ]
    if (value.volumes.length) lines.push(`索引卷：${value.volumes.join(' ')}`)
    if (value.error) lines.push(`说明：${value.error}`)
    if (value.hint) lines.push(`建议：${value.hint}`)
    return lines.join('\n')
  }
  if (value.kind === 'reveal') return `已请求在资源管理器中定位：${value.path}`
  return JSON.stringify(value, null, 2)
}

// ---------------------------------------------------------------- 注册

const OUTPUT = {
  schema: { type: 'object' },
  render: (_args, value) => [{ type: 'text', text: renderValue(value) }],
}

function defineTool({ name: toolName, description, parameters, run, readOnly = false }) {
  return {
    name: toolName,
    description,
    parameters: parameters || { type: 'object', properties: {} },
    output: OUTPUT,
    ...(readOnly ? { isConcurrencySafe: () => true } : {}),
    execute: async (args = {}, exec = {}) => run(args && typeof args === 'object' ? args : {}, exec || {}),
  }
}

function registerTools(ctx, state) {
  const disposers = []
  const add = (definition) => {
    if (typeof ctx.tools.register !== 'function') return
    disposers.push(ctx.tools.register(definition))
  }

  add(defineTool({
    name: 'everything_search',
    description:
      '用 Everything 的本地索引秒级搜索全盘文件与目录（不做递归遍历，比 dir/ls/find 快几个数量级）。'
      + 'query 用 Everything 语法：空格分隔多个词即 AND；支持 ext:js、size:>1mb、datemodified:today、parent:D:\\proj、regex 开关、!排除 等；'
      + `引号短语（如 "red blue"）按短语匹配，以 - 开头的词（如 -draft）按文件名通配处理。默认只按文件名/路径/元数据匹配，搜正文需 contentSearch:true。`
      + `**一次要试多个写法时用 queries 数组**（上限 ${MAX_QUERIES} 条，超出报错）：它们并行查询、一轮返回分组结果，比连着发多次调用省掉每次 1-3 秒的往返。`
      + `fields 可以只要 path（省 token）；命中数超过 maxResults 时自动给出总数（countWhenTruncated:false 可关）；用 offset（≤${MAX_OFFSET}）翻页。`,
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Everything 搜索表达式（单条）。只给 path 时可留空表示列出该目录下全部。' },
        queries: {
          type: 'array',
          items: { type: 'string' },
          description: `一次并行查多个表达式（最多 ${MAX_QUERIES} 条，超出报错），返回按表达式分组的结果。与 query 二选一，优先用这个。`,
        },
        path: { type: 'string', description: '限定目录（等价 -path），只搜这个目录及其子目录；queries 模式下对每一组都生效。' },
        kind: { type: 'string', enum: ['all', 'files', 'folders'], description: 'all=文件和目录（默认）；files 只要文件；folders 只要目录。' },
        maxResults: { type: 'number', description: `每组最多返回多少条。单条查询默认 ${DEFAULT_LIMIT}，queries 多组时默认 ${MULTI_DEFAULT_LIMIT}；上限 ${MAX_LIMIT}。` },
        fields: {
          type: 'array',
          items: { type: 'string', enum: ['path', 'name', 'dir', 'size', 'modified'] },
          description: '要回传的字段（默认全给）。只要路径时给 ["path"]，能显著省 token。path 永远保留。',
        },
        offset: { type: 'number', description: `跳过前 N 条（0 基，最大 ${MAX_OFFSET}），用于翻页；对每条查询（含 queries 下各组）都生效。` },
        countWhenTruncated: { type: 'boolean', description: '结果超过一页时自动查精确总数（默认 true）；关掉可省一次查询，此时 total 为 null。' },
        contentSearch: { type: 'boolean', description: '允许 Everything 的正文检索语法（content:…）；默认关闭，只按文件名/路径/元数据匹配。开启后可能显著变慢。' },
        sort: { type: 'string', enum: [...SORTS], description: '排序字段；默认按名称。' },
        descending: { type: 'boolean', description: '配合 sort 反序。' },
        regex: { type: 'boolean', description: 'query 按正则解释（regex 作用于整条查询 / queries 的所有组）。' },
        matchPath: { type: 'boolean', description: '整路径匹配（而不只是文件名）。' },
        matchCase: { type: 'boolean', description: '区分大小写。' },
        wholeWord: { type: 'boolean', description: '整词匹配。' },
      },
    },
    readOnly: true,
    run: (args, exec) => search(state, args, exec),
  }))

  add(defineTool({
    name: 'everything_count',
    description: '只统计命中数量（不看内容，比 everything_search 更省），可选同时统计总大小。适合先判断范围再决定要不要列结果；支持 queries 一次统计多个表达式。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Everything 搜索表达式。' },
        queries: {
          type: 'array',
          items: { type: 'string' },
          description: `一次统计多个表达式（最多 ${MAX_QUERIES} 条，超出报错），返回按表达式分组的结果。与 query 二选一。`,
        },
        path: { type: 'string', description: '限定目录。' },
        kind: { type: 'string', enum: ['all', 'files', 'folders'], description: '计数对象。' },
        withSize: { type: 'boolean', description: '同时统计总大小（多一次查询）。' },
        contentSearch: { type: 'boolean', description: '允许 Everything 的正文检索语法（content:…）；默认关闭。' },
        regex: { type: 'boolean', description: 'query 按正则解释。' },
        matchPath: { type: 'boolean', description: '整路径匹配。' },
        matchCase: { type: 'boolean', description: '区分大小写。' },
        wholeWord: { type: 'boolean', description: '整词匹配。' },
      },
    },
    readOnly: true,
    run: (args, exec) => count(state, args, exec),
  }))

  add(defineTool({
    name: 'everything_status',
    description: '检查 Everything 是否在运行、es.exe 位置与版本、当前索引了哪些卷。搜索报错时先用它定位。',
    readOnly: true,
    run: (_args, exec) => status(state, exec),
  }))

  add(defineTool({
    name: 'everything_reveal',
    description: '在资源管理器中选中并显示某个文件或目录（给用户看，不影响 agent）。',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: '要定位的绝对路径。' } },
      required: ['path'],
    },
    run: (args, exec) => reveal(state, args, exec),
  }))

  return () => {
    for (const dispose of disposers) {
      try {
        if (typeof dispose === 'function') dispose()
      } catch {
        /* 忽略卸载异常 */
      }
    }
  }
}

// 工具语义、参数与排障提示都在各自的 description / 参数描述里；这里只留一条「优先用它」的取向（同一事实只说一次）。
const PROMPT = [
  '本会话装了「Everything 文件搜索」插件（Windows 本机索引）：搜索本机文件时优先用它，别用 Get-ChildItem / find / ls -R 逐层扫盘。',
].join('\n')

export function apply(ctx, config) {
  if (!IS_WINDOWS) return
  const state = createState(config)
  ctx.inject(['tools'], (tctx) => {
    tctx.effect(() => registerTools(tctx, state), name + ': tools')
  })
  ctx.inject(['systemPrompt'], (sctx) => {
    const register = () => sctx.systemPrompt.section({ name, order: 62, text: PROMPT })
    try {
      if (typeof sctx.effect === 'function') sctx.effect(register, name + ': prompt')
      else register()
    } catch {
      /* 提示词注入失败不影响工具 */
    }
  })
}
