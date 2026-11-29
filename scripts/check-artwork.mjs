// 校验证书/预览图是否符合 DSH 插件的图像规范
import fs from 'node:fs'
import path from 'node:path'

const root = path.join(import.meta.dirname, '..')

function check(file, expect) {
  const text = fs.readFileSync(path.join(root, file), 'utf8')
  const problems = []
  if (!text.trimStart().startsWith('<svg')) problems.push('不是以 <svg 开头')
  if (!text.includes('xmlns=')) problems.push('缺 xmlns')
  for (const banned of ['<text', '<style', '<script', '<image', '<foreignObject', '<animate']) {
    if (text.includes(banned)) problems.push('含禁用元素 ' + banned)
  }
  const dim = /width="(\d+)" height="(\d+)"/.exec(text)
  if (!dim) problems.push('缺 width/height 属性')
  else if (dim[1] !== expect.w || dim[2] !== expect.h) problems.push(`尺寸 ${dim[1]}x${dim[2]}，应为 ${expect.w}x${expect.h}`)
  const viewBox = /viewBox="([^"]+)"/.exec(text)
  if (!viewBox) problems.push('缺 viewBox')
  else if (expect.vb && viewBox[1] !== expect.vb) problems.push(`viewBox ${viewBox[1]}，应为 ${expect.vb}`)
  if (!/<rect|<circle|<path|<g/.test(text)) problems.push('没有任何图元')
  if (/<rect[^>]*\b(0|width="?\d+)[^>]*fill="#(?!none)/.test(text) && expect.noTile) {
    // 图标不应有铺满整块的底块
    if (/<rect width="36" height="36"/.test(text)) problems.push('图标画了整块底块')
  }
  console.log(`${problems.length ? 'FAIL' : 'PASS'}  ${file}  ${dim ? dim[1] + 'x' + dim[2] : ''}  ${text.length}B`)
  for (const p of problems) console.log('      - ' + p)
  return problems.length === 0
}

const ok1 = check('icon.svg', { w: '36', h: '36', vb: '0 0 36 36', noTile: true })
const ok2 = check('docs/preview.svg', { w: '640', h: '300', vb: '0 0 640 300' })

// 详情文档必须只含一张特色图
const detail = fs.readFileSync(path.join(root, 'docs', 'DETAIL.md'), 'utf8').trim()
const images = detail.match(/!\[[^\]]*\]\([^)]+\)/g) || []
const ok3 = images.length === 1
console.log(`${ok3 ? 'PASS' : 'FAIL'}  docs/DETAIL.md  图片数 ${images.length}（应为 1）`)
if (!ok3) for (const line of detail.split('\n')) console.log('      | ' + line)

process.exit(ok1 && ok2 && ok3 ? 0 : 1)
