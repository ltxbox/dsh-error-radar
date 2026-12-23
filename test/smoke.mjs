/**
 * test/smoke.mjs —— 最小自测：不起宿主，只用 lib/radar.js 跑一遍解析与状态。
 *
 * 覆盖（对应验收要求）：
 *   1. 能识别 error/warn（宿主日志格式），info 不误收；
 *   2. 同一签名只算一条、count 累加；
 *   3. offset 续读不重复计数——包括重建雷达实例（模拟重启）之后；
 *   4. 标记已修后默认清单里消失；
 *   5. 额外的护栏：半行不提前吃、文件变小从头读、state.json 无 BOM、预算三道闸、locale/icon/manifest 基本形状。
 *
 * 跑法（在包目录下）：node test/smoke.mjs
 */

import assert from 'node:assert/strict'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { canAutoFix, createRadar, normalizeConfig, recordFix } from '../lib/radar.js'

const quiet = { info() {}, warn() {}, error() {} }
let passed = 0
const failures = []

function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (err) {
    failures.push(name)
    console.log(`FAIL ${name}`)
    console.log(`  ${String(err?.stack ?? err).split('\n').slice(0, 4).join('\n  ')}`)
  }
}

const state = (radar) => radar.getState()
const entries = (radar) => Object.values(state(radar).errors)
const sumCounts = (radar) => entries(radar).reduce((n, entry) => n + (Number(entry.count) || 0), 0)
const unfixedCount = (radar) => entries(radar).filter((entry) => !entry.fixed).length

const root = mkdtempSync(join(tmpdir(), 'dsh-error-radar-smoke-'))
const hostLogDir = join(root, 'host-logs')
const stateDir = join(root, 'state')
const paths = {
  stateDir,
  stateFile: join(stateDir, 'state.json'),
  pendingFile: join(stateDir, 'pending.md'),
  hostLogDir,
}

try {
  mkdirSync(join(hostLogDir, 'ds-harness-remote'), { recursive: true })

  const hostLog = join(hostLogDir, 'ds-harness-remote', 'host.log')

  const makeRadar = () =>
    createRadar({
      config: normalizeConfig({ pollSeconds: 30 }),
      paths: { ...paths },
      log: quiet,
    })

  // 先空扫一次：模拟「插件早就跑过」。state 由此写出来，后面写入的报错才不是历史基线。
  // （首扫基线只发生在 state 文件不存在的第一拍，专门在下面用一个新 state 目录测。）
  const radar = makeRadar()
  await radar.poll()

  // 造一份宿主日志。
  // 两条 error 只差时间戳/pid/4 位状态码 → 规范化后应当同签名、count=2。
  writeFileSync(
    hostLog,
    [
      '2026-11-25T20:39:11.530Z [INFO] [ds-harness-remote] listening on 1245',
      '2026-11-25T20:39:12.001Z [WARN] [ds-harness-remote] reconnect attempt failed, retrying',
      '2026-11-25T20:39:13.002Z [ERROR] [ds-harness-remote] WebSocket error: ECONNRESET 127.0.0.1:1245',
      '2026-11-25T20:39:14.003Z [WARN] [bili] 超时：等待响应 3000ms',
      '2026-11-25T20:39:15.004Z [ERROR] [ws] 发送失败：ws 连接已关闭 (code 1006) pid=12345',
      '2026-11-25T20:39:16.005Z [ERROR] [ws] 发送失败：ws 连接已关闭 (code 1006) pid=99999',
      '',
    ].join('\n'),
    'utf8',
  )

  // ---- 1) 解析与识别 -----------------------------------------------------
  const first = await radar.poll()
  check('识别 error/warn：同一份宿主日志收 4 个签名', () => {
    assert.equal(first.newSigs.length, 4)
    assert.equal(entries(radar).length, 4)
  })
  check('同签名合并：只差时间戳/pid 的两条 error 合成一条、count=2', () => {
    const merged = entries(radar).find((entry) => entry.count === 2)
    assert.ok(merged, '没有 count=2 的签名')
    assert.equal(merged.level, 'error')
    assert.equal(entries(radar).filter((entry) => entry.count === 2).length, 1)
  })
  check('候选里 error 与 warn 各占一部分（不是把 info 也收进来）', () => {
    assert.equal(entries(radar).filter((entry) => entry.level === 'error').length, 2)
    assert.equal(entries(radar).filter((entry) => entry.level === 'warn').length, 2)
    assert.ok(!entries(radar).some((entry) => entry.sample.includes('listening on')))
  })
  check('每个签名记了 file / label / sample / first / last', () => {
    for (const entry of entries(radar)) {
      assert.ok(entry.file, '缺 file')
      assert.ok(entry.label, '缺 label')
      assert.ok(entry.sample, '缺 sample')
      assert.ok(entry.first && entry.last, '缺 first/last')
      assert.ok(entry.sample.length <= 200, 'sample 超过 200 字')
    }
  })

  // ---- 1.5) 首扫基线 / warn 不自动修 -------------------------------------
  // 全新 state（= 插件第一次跑）：这一拍扫到的全算历史报错，标 baseline 后归档。
  const baselineStateDir = join(root, 'state-baseline')
  const radarB = createRadar({
    config: normalizeConfig({ pollSeconds: 30 }),
    paths: {
      ...paths,
      stateDir: baselineStateDir,
      stateFile: join(baselineStateDir, 'state.json'),
      pendingFile: join(baselineStateDir, 'pending.md'),
    },
    log: quiet,
  })
  const baselinePoll = await radarB.poll()
  check('baseline：首次扫描的历史报错默认不列、摘要提示已归档', () => {
    assert.equal(baselinePoll.newSigs.length, 4)
    assert.ok(
      baselinePoll.newSigs.every((entry) => entry.baseline === true),
      '首次扫描的签名应当全部标 baseline',
    )
    const text = radarB.digest({})
    for (const entry of baselinePoll.newSigs) {
      assert.ok(!text.includes(`[${entry.sig}]`), `基线签名出现在默认清单里：${entry.sig}`)
    }
    assert.ok(text.includes('另有 4 条历史报错已归档'), `摘要缺少归档提示：${text}`)
    assert.match(text, /共 0 条未修。$/)
    // includeBaseline 打开后才列，并标出来源是历史基线
    const withBaseline = radarB.digest({ includeBaseline: true })
    assert.ok(withBaseline.includes(`[${baselinePoll.newSigs[0].sig}]`))
    assert.ok(withBaseline.includes('（历史基线）'))
    // 自动修永远不碰基线
    const errorEntry = baselinePoll.newSigs.find((entry) => entry.level === 'error')
    const gate = radarB.shouldAutoFix(errorEntry.sig)
    assert.equal(gate.ok, false)
    assert.equal(gate.kind, 'baseline')
  })
  check('warn 不触发自动修（只统计、只进清单）', () => {
    const warnEntry = entries(radar).find((entry) => entry.level === 'warn')
    assert.ok(warnEntry, '没有 warn 条目')
    const gate = radar.shouldAutoFix(warnEntry.sig)
    assert.equal(gate.ok, false)
    assert.equal(gate.kind, 'warn')
    assert.ok(radar.digest({}).includes(`[${warnEntry.sig}]`), 'warn 应该照常出现在清单里')
  })

  // ---- 2) offset 续读不重复 ----------------------------------------------
  const second = await radar.poll()
  check('同一批日志再巡检一次：没有新签名、次数不涨', () => {
    assert.equal(second.newSigs.length, 0)
    assert.equal(sumCounts(radar), 5)
  })

  const radar2 = makeRadar() // 模拟重启：从 state.json 接着读
  await radar2.ready()
  await radar2.flush()
  const afterRestart = await radar2.poll()
  check('重启后续读：offset 生效，不重复计数', () => {
    assert.equal(afterRestart.newSigs.length, 0)
    assert.equal(sumCounts(radar2), 5)
    assert.equal(entries(radar2).length, 4)
  })

  // ---- 3) 追加内容能被后续读到 ------------------------------------------
  appendFileSync(hostLog, '2026-11-25T21:00:00.000Z [ERROR] [channel] 连接断开：upstream WS closed\n', 'utf8')
  const third = await radar2.poll()
  const appendedSig = third.newSigs[0]?.sig
  check('追加新错误：读到 1 条新签名，总数变成 5 条未修', () => {
    assert.equal(third.newSigs.length, 1)
    assert.ok(appendedSig)
    assert.equal(unfixedCount(radar2), 5)
  })
  check('digest 默认只列未修，最后一行是总数', () => {
    const text = radar2.digest({})
    assert.ok(text.includes(`[${appendedSig}] ×1`), 'digest 里没有新签名')
    assert.match(text, /共 5 条未修。$/)
    const lines = text.split('\n')
    assert.equal(lines.length, 5 + 1)
  })
  check('digest 行格式符合 [sig] ×n 最后 时间 来源 — 原文', () => {
    const line = radar2.digest({}).split('\n')[0]
    assert.match(
      line,
      /^\[[0-9a-f]{12}\] ×\d+ 最后 (?:\d{2}-\d{2} )?\d{2}:\d{2}:\d{2} \S.* — .+$/,
      `行格式不对：${line}`,
    )
  })

  // ---- 4) 半行不提前吃 ---------------------------------------------------
  appendFileSync(hostLog, '2026-11-25T21:01:00.000Z [ERROR] [channel] 半行还没写完', 'utf8') // 故意不带换行
  const partialPoll = await radar2.poll()
  check('没写换行的半行不会被吃掉', () => {
    assert.equal(partialPoll.newSigs.length, 0)
    assert.equal(sumCounts(radar2), 6)
  })
  appendFileSync(hostLog, ' 后面的内容\n', 'utf8')
  const completedPoll = await radar2.poll()
  check('补上换行后整行只算一次', () => {
    assert.equal(completedPoll.newSigs.length, 1)
    assert.equal(sumCounts(radar2), 7)
    assert.equal(unfixedCount(radar2), 6)
  })

  // ---- 5) 标记已修后从清单消失 ------------------------------------------
  const mergedSig = entries(radar2).find((entry) => entry.count === 2).sig
  const beforeFixed = unfixedCount(radar2)
  const markResult = radar2.markFixed({ sig: mergedSig, note: 'smoke：确认连接重试逻辑修好' })
  await radar2.flush()
  check('markFixed 返回一句人话、未修数 -1', () => {
    assert.equal(markResult.ok, true)
    assert.match(markResult.text, /已修/)
    assert.equal(unfixedCount(radar2), beforeFixed - 1)
  })
  check('标记已修后，默认 digest 里没有这一条', () => {
    const text = radar2.digest({})
    assert.ok(!text.includes(`[${mergedSig}]`), '已修签名还在默认清单里')
    assert.match(text, new RegExp(`共 ${beforeFixed - 1} 条未修。$`))
  })
  check('onlyUnfixed=false 时能看到它，并带已修说明', () => {
    const text = radar2.digest({ onlyUnfixed: false })
    assert.ok(text.includes(`[${mergedSig}]`))
    assert.ok(text.includes('已修：smoke：确认连接重试逻辑修好'))
    assert.match(text, /共 \d+ 条未修，1 条已修。$/)
  })
  check('标记不存在的签名不抛，只回一句话', () => {
    const result = radar2.markFixed({ sig: 'ffffffffffff', note: '' })
    assert.equal(result.ok, false)
    assert.match(result.text, /没找到签名/)
  })
  check('limit 参数生效：1 行 + 总数行', () => {
    const lines = radar2.digest({ limit: 1 }).split('\n')
    assert.equal(lines.length, 2)
    assert.match(lines[0], /^\[[0-9a-f]{12}\] /)
  })

  // ---- 6) pending.md 退化清单 -------------------------------------------
  const pendingResult = await radar2.writePending('smoke：没有 sessionController')
  check('pending.md 能写出来，包含未修的一条', () => {
    assert.equal(pendingResult.ok, true)
    assert.ok(existsSync(paths.pendingFile))
    const text = readFileSync(paths.pendingFile, 'utf8')
    assert.ok(text.includes('# 报错雷达待修清单'))
    assert.ok(text.includes('[ffffffffffff]') === false) // 未知签名不该凭空出现
    assert.match(text, /\[[0-9a-f]{12}\] ×\d+ 最后 /)
    assert.ok(text.includes('没有 sessionController'))
  })

  // ---- 7) state.json 形状 ------------------------------------------------
  check('state.json 是 UTF-8 无 BOM 的合法 JSON，含 offsets 与 errors', () => {
    const raw = readFileSync(paths.stateFile)
    if (raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) throw new Error('state.json 带 BOM')
    const parsed = JSON.parse(raw.toString('utf8'))
    assert.equal(parsed.version, 1)
    assert.ok(Object.keys(parsed.offsets).length >= 1)
    assert.ok(Object.keys(parsed.errors).length >= 6)
    assert.ok(parsed.fixes && typeof parsed.fixes.rounds === 'number')
  })
  check('状态目录里没有留下半截临时文件', () => {
    assert.equal(existsSync(`${paths.stateFile}.tmp`), false)
  })

  // ---- 8) 文件变小（轮转/截断）从头读 ------------------------------------
  writeFileSync(hostLog, '2026-11-25T22:00:00.000Z [ERROR] [ds-harness-remote] 轮转后新日志里的一条错误\n', 'utf8')
  const rotated = await radar2.poll()
  check('日志文件变小后从头读，新内容能收到', () => {
    assert.equal(rotated.newSigs.length, 1)
    assert.ok(radar2.digest({}).includes(rotated.newSigs[0].sig))
  })

  // ---- 9) 自动修复预算（纯函数） ----------------------------------------
  check('预算：默认配置下第一轮放行', () => {
    const st = { version: 1, offsets: {}, errors: {}, fixes: { day: '', rounds: 0, lastPromptAt: '' } }
    const base = new Date(2026, 10, 26, 9, 0, 0).getTime()
    const gate = canAutoFix(st, { sig: 'aaa' }, normalizeConfig({}), base)
    assert.equal(gate.ok, true, gate.why)
  })
  check('预算：两轮之间至少 30 分钟', () => {
    const base = new Date(2026, 10, 26, 9, 0, 0).getTime()
    const st = { version: 1, offsets: {}, errors: { aaa: { sig: 'aaa' } }, fixes: { day: '', rounds: 0, lastPromptAt: '' } }
    recordFix(st, 'aaa', 'sess-1', base)
    const early = canAutoFix(st, { sig: 'bbb' }, normalizeConfig({}), base + 5 * 60_000)
    assert.equal(early.ok, false)
    assert.match(early.why, /分钟/)
    const later = canAutoFix(st, { sig: 'bbb' }, normalizeConfig({}), base + 31 * 60_000)
    assert.equal(later.ok, true, later.why)
  })
  check('预算：每天最多 3 轮', () => {
    const base = new Date(2026, 10, 26, 9, 0, 0).getTime()
    const st = { version: 1, offsets: {}, errors: {}, fixes: { day: '', rounds: 0, lastPromptAt: '' } }
    let t = base
    for (let i = 0; i < 3; i += 1) {
      assert.equal(canAutoFix(st, { sig: `s${i}` }, normalizeConfig({}), t).ok, true)
      recordFix(st, `s${i}`, `sess-${i}`, t)
      t += 31 * 60_000
    }
    const fourth = canAutoFix(st, { sig: 's3' }, normalizeConfig({}), t)
    assert.equal(fourth.ok, false)
    assert.match(fourth.why, /上限/)
  })
  check('预算：同一签名 24 小时内只修一次', () => {
    const base = new Date(2026, 10, 26, 9, 0, 0).getTime()
    const st = { version: 1, offsets: {}, errors: { aaa: { sig: 'aaa' } }, fixes: { day: '', rounds: 0, lastPromptAt: '' } }
    recordFix(st, 'aaa', 'sess-1', base)
    const again = canAutoFix(st, st.errors.aaa, normalizeConfig({}), base + 2 * 60 * 60_000)
    assert.equal(again.ok, false)
    assert.match(again.why, /24 小时/)
  })
  check('预算：autoFix=false 时一律不开', () => {
    const st = { version: 1, offsets: {}, errors: {}, fixes: { day: '', rounds: 0, lastPromptAt: '' } }
    const gate = canAutoFix(st, { sig: 'aaa' }, normalizeConfig({ autoFix: false }), Date.now())
    assert.equal(gate.ok, false)
  })

  // ---- 9.5) 内置忽略表 ---------------------------------------------------
  appendFileSync(hostLog, '2026-11-25T23:00:00.000Z [ERROR] [ds-harness-remote] Remote domain unavailable\n', 'utf8')
  const ignorePoll = await radar2.poll()
  check('忽略表：命中内置噪音的报错不进默认清单、仍计数、不自动修', () => {
    assert.equal(ignorePoll.newSigs.length, 1)
    const ignoredEntry = ignorePoll.newSigs[0]
    assert.equal(ignoredEntry.ignored, true, '应当命中 Remote domain unavailable')
    const text = radar2.digest({})
    assert.ok(!text.includes(`[${ignoredEntry.sig}]`), '噪音签名出现在默认清单里')
    assert.ok(text.includes('已知噪音 1 条'), `摘要缺少噪音数量：${text}`)
    assert.ok(!radar2.digest({ includeBaseline: true }).includes(`[${ignoredEntry.sig}]`), '打开基线也不该列噪音')
    const gate = radar2.shouldAutoFix(ignoredEntry.sig)
    assert.equal(gate.ok, false)
    assert.equal(gate.kind, 'ignored')
    // 计数照记：排障时还能在 state 里翻到
    assert.equal(entries(radar2).find((entry) => entry.sig === ignoredEntry.sig)?.count, 1)
  })

  // ---- 10) 清单文件/图标基本形状 ------------------------------------------
  check('package.json / locale 能解析，icon.svg 是合法 SVG 且不含脚本', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    assert.equal(pkg.name, 'dsh-error-radar')
    assert.match(pkg.version, /^0\.\d+\.\d+$/) // 版本会随发版变，形状对就行
    assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
    assert.equal(pkg.exports['.'], './lib/index.js')
    for (const locale of ['en', 'zh']) {
      const meta = JSON.parse(readFileSync(new URL(`../locale/${locale}.json`, import.meta.url), 'utf8'))
      assert.ok(meta.meta.title && meta.meta.description)
    }
    const icon = readFileSync(new URL('../icon.svg', import.meta.url), 'utf8')
    assert.match(icon, /^<svg[\s>]/)
    assert.ok(!/<script|<foreignObject|<image|<style|<text/i.test(icon))
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log('')
if (failures.length) {
  console.log(`${passed} passed, ${failures.length} failed: ${failures.join('; ')}`)
  process.exitCode = 1
} else {
  console.log(`${passed} passed, 0 failed`)
}
