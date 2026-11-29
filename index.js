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
const DEFAULT_TIMEOUT = 20000
const FIELDS = new Set(['path', 'name', 'dir', 'size', 'modified'])

// 随包携带的 es.exe 版本（voidtools ES，MIT）；下载兜底时用同一份校验值
const ES_VERSION = '1.1.1.40'
const ES_DOWNLOAD_URL = 'https://www.voidtools.com/ES-1.1.1.40.x86.zip'
const ES_X86_SHA256 = '871B0F2E9E612219B9CCEB3EAFA3D894A0E64E27998747DFD6F9589639DC66F5'

const IS_WINDOWS = process.platform === 'win32'

/** 可配置项（cordis.patch.yml 里写 config: { ... }），也可用环境变量覆盖 es 路径。 */
const settings = {
  esPath: '',
  defaultLimit: DEFAULT_LIMIT,
  timeoutMs: DEFAULT_TIMEOUT,
  cacheDir: '',
  autoDownload: true,
}

function applyConfig(config) {
  const raw = config && typeof config === 'object' ? config : {}
  if (typeof raw.esPath === 'string' && raw.esPath.trim()) settings.esPath = raw.esPath.trim()
  if (raw.defaultLimit !== undefined) settings.defaultLimit = clampInt(raw.defaultLimit, 1, MAX_LIMIT, DEFAULT_LIMIT)
  if (raw.timeoutMs !== undefined) settings.timeoutMs = clampInt(raw.timeoutMs, 1000, 600000, DEFAULT_TIMEOUT)
  if (typeof raw.cacheDir === 'string' && raw.cacheDir.trim()) settings.cacheDir = raw.cacheDir.trim()
  if (raw.autoDownload !== undefined) settings.autoDownload = Boolean(raw.autoDownload)
  // es 路径可能变了（例如从 bundled 切到自定义），丢掉旧缓存重新定位
  esCache = null
}

function cacheDir() {
  if (settings.cacheDir) return settings.cacheDir
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  return path.join(base, 'dsh-everything')
}
const SORTS = new Set(['name', 'path', 'size', 'extension', 'date-created', 'date-modified', 'date-accessed', 'date-recently-changed', 'run-count'])

// ---------------------------------------------------------------- es.exe 定位

let esCache = null

function esCandidates() {
  const list = []
  if (settings.esPath) list.push(settings.esPath)
  if (process.env.DSH_EVERYTHING_ES) list.push(process.env.DSH_EVERYTHING_ES)
  if (__dirname) list.push(path.join(__dirname, 'bin', 'es.exe'))
  list.push(path.join(cacheDir(), 'es.exe'))
  list.push('C:\\Program Files\\Everything\\es.exe')
  list.push('C:\\Program Files (x86)\\Everything\\es.exe')
  list.push(path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Everything', 'es.exe'))
  return list
}

function resolveEs() {
  if (esCache) {
    try {
      if (fs.statSync(esCache).isFile()) return esCache
    } catch {
      esCache = null
    }
  }
  for (const candidate of esCandidates()) {
    try {
      if (candidate && fs.statSync(candidate).isFile()) {
        esCache = candidate
        return candidate
      }
    } catch {
      /* 继续找下一个 */
    }
  }
  return null
}

// ------------------------------------------------------------ es.exe 自动安装
// 本机没装 es.exe 时从 voidtools 官方下载，按固定 SHA256 校验后才使用。

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase()
}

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

let downloadPromise = null

async function installEs() {
  if (downloadPromise) return downloadPromise
  downloadPromise = (async () => {
    const dir = cacheDir()
    fs.mkdirSync(dir, { recursive: true })
    const target = path.join(dir, 'es.exe')
    if (fs.existsSync(target) && sha256File(target) === ES_X86_SHA256) {
      esCache = target
      return target
    }
    const zipPath = path.join(dir, 'ES-' + ES_VERSION + '.x86.zip')
    await downloadFile(ES_DOWNLOAD_URL, zipPath)
    await extractEs(zipPath, dir)
    if (!fs.existsSync(target)) throw new Error('解压后没有找到 es.exe')
    const got = sha256File(target)
    if (got !== ES_X86_SHA256) {
      fs.rmSync(target, { force: true })
      throw new Error('下载的 es.exe 校验不通过（' + got.slice(0, 16) + '…），已删除')
    }
    esCache = target
    return target
  })()
  try {
    return await downloadPromise
  } finally {
    downloadPromise = null
  }
}

async function ensureEs() {
  const found = resolveEs()
  if (found) return found
  if (!IS_WINDOWS) {
    throw new Error('Everything 只有 Windows 版（它索引的是 NTFS 卷）。当前系统是 ' + process.platform + '，这个插件用不上；非 Windows 上找文件请用 glob / grep 工具。')
  }
  if (!settings.autoDownload) {
    throw new Error('找不到 es.exe，且 autoDownload 已关闭。请安装 Everything 官方命令行工具（voidtools.com/downloads 里的 ES），或把 esPath 配成 es.exe 的完整路径，或设置环境变量 DSH_EVERYTHING_ES。')
  }
  try {
    return await installEs()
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

/** 跑一次性动作命令（-version / -get-result-count 等），返回 stdout 纯文本。 */
async function runEsText(args, timeoutMs) {
  const es = await ensureEs()
  const limit = clampInt(timeoutMs, 1000, 600000, settings.timeoutMs)
  try {
    const { stdout } = await execFileAsync(es, args, {
      timeout: limit,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      encoding: 'utf8',
    })
    return String(stdout || '').replace(/^\uFEFF/, '').trim()
  } catch (error) {
    throw new Error(explainFailure(error, limit))
  }
}

/** 跑搜索并把结果导出成 UTF-8 CSV，返回 CSV 文本（已按 header 对齐）。 */
async function runEsCsv(searchArgs, timeoutMs) {
  const es = await ensureEs()
  const limit = clampInt(timeoutMs, 1000, 600000, settings.timeoutMs)
  const stamp = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const file = path.join(os.tmpdir(), `dsh-everything-${stamp}.csv`)
  try {
    await execFileAsync(es, [...searchArgs, '-export-csv', file, '-utf8-bom'], {
      timeout: limit,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
      encoding: 'buffer',
    })
    if (!fs.existsSync(file)) return ''
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  } catch (error) {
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
  for (const line of lines) {
    const cells = parseCsvLine(line)
    if (cells.length === header.length) rows.push(cells)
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

function escapeQuery(text) {
  const q = String(text)
  // es 把以 - 或 / 开头的搜索词当开关，用 ^ 前缀转义
  return /^[-/]/.test(q) ? `^${q}` : q
}

/**
 * 按空白拆成多个 argv，但保护用户写的引号短语（Everything 里 "a b" 表示短语）。
 * 为什么要拆：es.exe 收到「含空格的单个参数」时会把整串当成一个字面词，`q ext:jpg` / `q !ext:txt` 会直接 0 命中。
 */
function splitQueryTerms(text) {
  const terms = []
  let cur = ''
  let inQuote = false
  for (const ch of String(text)) {
    if (ch === '"') {
      inQuote = !inQuote
      cur += ch
      continue
    }
    if (!inQuote && /\s/.test(ch)) {
      if (cur) terms.push(cur)
      cur = ''
      continue
    }
    cur += ch
  }
  if (cur) terms.push(cur)
  return terms
}

/** 构造筛选参数（path / kind / 匹配开关 / 搜索词），搜索与计数共用同一套，避免计数和结果口径不一致。 */
function buildFilters(args) {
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
  if (args.regex) {
    filters.push('-regex')
    if (query) filters.push(escapeQuery(query))
  } else if (query) {
    // 逐个词作为独立 argv（含空格的单参数会被 es 当字面串，见 splitQueryTerms 注释）
    for (const term of splitQueryTerms(query)) filters.push(escapeQuery(term))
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

/** 把 query / queries / path 归一成查询列表（空字符串表示「只按 path 列目录」）。 */
function normalizeQueries(args) {
  const list = Array.isArray(args.queries)
    ? args.queries.map((q) => String(q === null || q === undefined ? '' : q).trim()).filter((q) => q.length > 0)
    : []
  if (list.length) return list.slice(0, MAX_QUERIES)
  const single = String(args.query === null || args.query === undefined ? '' : args.query).trim()
  if (single) return [single]
  if (args.path) return ['']
  throw new Error('query 或 queries 不能为空（至少要给搜索词，或用 path 限定目录）')
}

/** 跑一条查询（单组与批量共用），返回该组的原始结果。 */
async function searchOnce(args, query, limit, fieldSet) {
  const started = Date.now()
  const { filters, scopedPath } = buildFilters({ ...args, query })
  const offset = clampInt(args.offset, 0, Number.MAX_SAFE_INTEGER, 0)
  const sort = String(args.sort || '').toLowerCase()

  const display = ['-n', String(limit)]
  if (offset > 0) display.push('-offset', String(offset))
  if (sort) {
    display.push('-sort', sort)
    if (args.descending) display.push('-sort-descending')
  }
  display.push(...filters, '-size', '-date-modified', '-date-format', '1')

  const csv = await runEsCsv(display)
  const { header, rows } = parseCsv(csv)

  const sizeIdx = columnIndex(header, [/^size$/i], -1)
  const dateIdx = columnIndex(header, [/date modified/i, /^date/i], -1)
  const pathIdx = columnIndex(header, [/filename/i, /^path$/i, /^name$/i], Math.max(0, header.length - 1))

  const results = rows.map((cells) => {
    const full = cells[pathIdx] || ''
    const dir = path.dirname(full)
    return pickFields({
      path: full,
      name: path.basename(full),
      dir: dir === '.' ? '' : dir,
      size: sizeIdx >= 0 ? Number(cells[sizeIdx]) || 0 : null,
      modified: dateIdx >= 0 ? formatTime(cells[dateIdx]) : null,
    }, fieldSet)
  })

  const truncated = results.length >= limit
  let total = null
  if (truncated && args.countWhenTruncated !== false) {
    try {
      // 用同一套筛选条件计数，正则/大小写等开关不会丢
      const raw = await runEsText([...filters, '-get-result-count'], args.timeoutMs)
      const n = Number.parseInt(raw, 10)
      if (Number.isFinite(n)) total = n
    } catch {
      /* 统计失败不影响结果 */
    }
  } else if (!truncated) {
    total = offset + results.length
  }

  return {
    query,
    scope: scopedPath || null,
    total,
    shown: results.length,
    truncated,
    offset,
    elapsedMs: Date.now() - started,
    results,
  }
}

async function search(args = {}) {
  const started = Date.now()
  const fieldSet = parseFields(args)
  const queries = normalizeQueries(args)

  // 多模式：一轮调用并行查多种可能，省掉多次往返
  if (queries.length > 1) {
    const limit = clampInt(args.maxResults ?? args.limit, 1, MAX_LIMIT, MULTI_DEFAULT_LIMIT)
    const groups = await Promise.all(queries.map(async (query) => {
      try {
        return await searchOnce({ ...args, countWhenTruncated: args.countWhenTruncated !== false }, query, limit, fieldSet)
      } catch (error) {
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

  const single = await searchOnce(args, queries[0], clampInt(args.maxResults ?? args.limit, 1, MAX_LIMIT, settings.defaultLimit), fieldSet)
  return { kind: 'search', elapsedMs: Date.now() - started, ...single }
}

async function count(args = {}) {
  const { filters, query, scopedPath } = buildFilters(args)
  const countRaw = await runEsText([...filters, '-get-result-count'], args.timeoutMs)
  const n = Number.parseInt(countRaw, 10)
  let totalSize = null
  if (args.withSize) {
    try {
      const sizeRaw = await runEsText([...filters, '-get-total-size'], args.timeoutMs)
      const clean = sizeRaw.replace(/,/g, '').trim()
      // 纯数字 = 字节数；否则原样保留（如 "12.3 GB"）
      totalSize = /^\d+$/.test(clean) ? Number(clean) : sizeRaw
    } catch {
      /* 忽略 */
    }
  }
  return {
    kind: 'count',
    query,
    scope: scopedPath || null,
    count: Number.isFinite(n) ? n : null,
    totalSize,
    raw: Number.isFinite(n) ? null : String(countRaw ?? ''),
  }
}

function describeEsSource(es) {
  if (settings.esPath && es === settings.esPath) return 'config.esPath'
  if (process.env.DSH_EVERYTHING_ES && es === process.env.DSH_EVERYTHING_ES) return 'env:DSH_EVERYTHING_ES'
  if (__dirname && es === path.join(__dirname, 'bin', 'es.exe')) return 'bundled'
  if (es === path.join(cacheDir(), 'es.exe')) return 'downloaded'
  return 'system'
}

async function status() {
  const es = resolveEs()
  const report = {
    kind: 'status',
    platform: process.platform,
    supported: IS_WINDOWS,
    esPath: es || null,
    esSource: es ? describeEsSource(es) : null,
    esVersion: null,
    everythingVersion: null,
    running: false,
    volumes: [],
    config: {
      esPath: settings.esPath || null,
      defaultLimit: settings.defaultLimit,
      timeoutMs: settings.timeoutMs,
      cacheDir: cacheDir(),
      autoDownload: settings.autoDownload,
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
    report.hint = settings.autoDownload
      ? '第一次调用搜索会自动从 voidtools 下载 es.exe（约 110KB，校验 SHA256 后使用）。也可以把 esPath 配成已有的 es.exe。'
      : 'autoDownload 已关闭；请把 esPath 配成 es.exe 的完整路径，或设置环境变量 DSH_EVERYTHING_ES。'
    return report
  }
  try {
    report.esVersion = await runEsText(['-version'], 8000)
  } catch (error) {
    report.error = String(error.message || error)
  }
  try {
    report.everythingVersion = await runEsText(['-get-everything-version'], 8000)
    report.running = true
  } catch (error) {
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

async function reveal(args = {}) {
  const target = String(args.path || '').trim()
  if (!target) throw new Error('path 不能为空')
  if (!fs.existsSync(target)) throw new Error(`路径不存在：${target}`)
  const { spawn } = await import('node:child_process')
  const child = spawn('explorer.exe', [`/select,${target}`], { detached: true, stdio: 'ignore', windowsHide: false })
  child.unref()
  return { kind: 'reveal', path: target, opened: true }
}

// ---------------------------------------------------------------- 渲染

function renderSearch(value) {
  const head = `# ${value.shown}${value.total !== null && value.total !== undefined ? `/${value.total}` : ''} 条 · ${value.elapsedMs}ms · query=${JSON.stringify(value.query)}${value.scope ? ` · path=${value.scope}` : ''}`
  if (!value.results.length) return `${head}\n（无结果：检查拼写或放宽 path / kind；Everything 用空格表示 AND，别写 AND/OR；排除用 !ext:xxx 而不是 -ext:xxx）`
  const lines = value.results.map((item, i) => {
    const meta = [item.size !== undefined ? formatSize(item.size) : '', item.modified || ''].filter(Boolean).join('  ')
    return `${String(i + 1 + (value.offset || 0)).padStart(2)}  ${item.path}${meta ? `  ${meta}` : ''}`
  })
  const tail = value.total !== null && value.total !== undefined && value.total > value.shown + (value.offset || 0)
    ? `\n…另有 ${value.total - value.shown - (value.offset || 0)} 条，用 offset=${value.shown + (value.offset || 0)} 翻页`
    : ''
  return `${head}\n${lines.join('\n')}${tail}`
}

function renderSearchMulti(value) {
  const head = `# ${value.groupCount} 组 · ${value.elapsedMs}ms（并行）`
  const blocks = value.groups.map((group) => {
    const label = group.query ? JSON.stringify(group.query) : '(仅 path)'
    if (group.error) return `▸ ${label}  失败：${group.error}`
    const totalText = group.total !== null && group.total !== undefined ? `${group.shown}/${group.total}` : `≥${group.shown}`
    const title = `▸ ${label}  ${totalText} 条 · ${group.elapsedMs}ms`
    if (!group.results.length) return `${title}\n  （无结果：空格=AND；排除用 !ext:xxx，没有 AND/OR 关键字）`
    const lines = group.results.map((item, i) => {
      const meta = [item.size !== undefined ? formatSize(item.size) : '', item.modified || ''].filter(Boolean).join('  ')
      return `  ${String(i + 1 + (group.offset || 0)).padStart(2)}  ${item.path}${meta ? `  ${meta}` : ''}`
    })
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
  if (value.kind === 'reveal') return `已在资源管理器中定位：${value.path}`
  return JSON.stringify(value, null, 2)
}

// ---------------------------------------------------------------- 注册

const OUTPUT = {
  schema: { type: 'object' },
  render: (_args, value) => [{ type: 'text', text: renderValue(value) }],
}

function defineTool({ name: toolName, description, parameters, run }) {
  return {
    name: toolName,
    description,
    parameters: parameters || { type: 'object', properties: {} },
    output: OUTPUT,
    execute: async (args = {}) => run(args && typeof args === 'object' ? args : {}),
  }
}

function registerTools(ctx) {
  const disposers = []
  const add = (definition) => {
    if (typeof ctx.tools.register !== 'function') return
    disposers.push(ctx.tools.register(definition))
  }

  add(defineTool({
    name: 'everything_search',
    description:
      '用 Everything 的本地索引秒级搜索全盘文件与目录（不做递归遍历，比 dir/ls/find 快几个数量级）。'
      + 'query 用 Everything 语法：空格分隔多个词即 AND；支持 ext:js、size:>1mb、datemodified:today、parent:D:\\proj、regex 开关、!排除 等。'
      + '**一次要试多个写法时用 queries 数组**（上限 10 条）：它们并行查询、一轮返回分组结果，比连着发多次调用省掉每次 1-3 秒的往返。'
      + 'fields 可以只要 path（省 token）；大小与时间默认带上。命中数超过 maxResults 时自动给出总数和翻页方式。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Everything 搜索表达式（单条）。只给 path 时可留空表示列出该目录下全部。' },
        queries: {
          type: 'array',
          items: { type: 'string' },
          description: `一次并行查多个表达式（上限 ${MAX_QUERIES} 条），返回按表达式分组的结果。与 query 二选一，优先用这个。`,
        },
        path: { type: 'string', description: '限定目录（等价 -path），只搜这个目录及其子目录；queries 模式下对每一组都生效。' },
        kind: { type: 'string', enum: ['all', 'files', 'folders'], description: 'all=文件和目录（默认）；files 只要文件；folders 只要目录。' },
        maxResults: { type: 'number', description: `每组最多返回多少条。单条查询默认 ${DEFAULT_LIMIT}，queries 多组时默认 ${MULTI_DEFAULT_LIMIT}；上限 ${MAX_LIMIT}。` },
        fields: {
          type: 'array',
          items: { type: 'string', enum: ['path', 'name', 'dir', 'size', 'modified'] },
          description: '要回传的字段（默认全给）。只要路径时给 ["path"]，能显著省 token。path 永远保留。',
        },
        offset: { type: 'number', description: '跳过前 N 条（0 基），用于翻页。单条查询专用，queries 模式下不推荐用。' },
        sort: { type: 'string', enum: [...SORTS], description: '排序字段；默认按名称。' },
        descending: { type: 'boolean', description: '配合 sort 反序。' },
        regex: { type: 'boolean', description: 'query 按正则解释。' },
        matchPath: { type: 'boolean', description: '整路径匹配（而不只是文件名）。' },
        matchCase: { type: 'boolean', description: '区分大小写。' },
        wholeWord: { type: 'boolean', description: '整词匹配。' },
      },
    },
    run: search,
  }))

  add(defineTool({
    name: 'everything_count',
    description: '只统计命中数量（不看内容，比 everything_search 更省），可选同时统计总大小。适合先判断范围再决定要不要列结果。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Everything 搜索表达式。' },
        path: { type: 'string', description: '限定目录。' },
        kind: { type: 'string', enum: ['all', 'files', 'folders'], description: '计数对象。' },
        withSize: { type: 'boolean', description: '同时统计总大小（多一次查询）。' },
        regex: { type: 'boolean', description: 'query 按正则解释。' },
        matchPath: { type: 'boolean', description: '整路径匹配。' },
        matchCase: { type: 'boolean', description: '区分大小写。' },
        wholeWord: { type: 'boolean', description: '整词匹配。' },
      },
      required: ['query'],
    },
    run: count,
  }))

  add(defineTool({
    name: 'everything_status',
    description: '检查 Everything 是否在运行、es.exe 位置与版本、当前索引了哪些卷。搜索报错时先用它定位。',
    run: status,
  }))

  add(defineTool({
    name: 'everything_reveal',
    description: '在资源管理器中选中并显示某个文件或目录（给用户看，不影响 agent）。',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: '要定位的绝对路径。' } },
      required: ['path'],
    },
    run: reveal,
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

const PROMPT = [
  '本会话装了「Everything 文件搜索」插件（Windows）：搜索本机文件时优先用它，别用 Get-ChildItem / find / ls -R 逐层扫盘。',
  'everything_search 走 Everything 的 NTFS 索引，全盘毫秒级；query 支持 Everything 语法（ext:js、size:>1mb、datemodified:today、parent:路径、!排除、空格=AND）。',
  '一次要试多个写法（换关键词、加/去条件、正则+普通各来一遍）时，把它们放进 queries 数组一次发出去：并行执行、一轮返回，别连着发多次工具调用。',
  '只要路径时给 fields:["path"] 省 token；先 everything_count 判断范围，再 everything_search 取路径；结果里的绝对路径可以直接喂给 read / edit。',
  '搜索报「Everything 没有运行」时用 everything_status 确认，再提示用户安装或启动 Everything。',
].join('\n')

export function apply(ctx, config) {
  applyConfig(config)
  if (!IS_WINDOWS) return
  ctx.inject(['tools'], (tctx) => {
    tctx.effect(() => registerTools(tctx), name + ': tools')
  })
  ctx.inject(['systemPrompt'], (sctx) => {
    try {
      sctx.systemPrompt.section({ name: name, order: 62, text: PROMPT })
    } catch {
      /* 提示词注入失败不影响工具 */
    }
  })
}
