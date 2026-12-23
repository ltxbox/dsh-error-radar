/**
 * radar.js —— 报错雷达的核心：读日志、判定、去重、落盘、出清单。
 *
 * 为什么把核心放在这个文件里、不直接写进 index.js：
 *   1. 这里**不 import 任何 DSH 包**，单独在 node 下就能跑（test/smoke.mjs 就是这么测的）；
 *   2. 插件入口（lib/index.js）只负责跟宿主打交道：注册工具、起定时器、开 agent 会话。
 *   这样「怎么读日志」和「怎么跟宿主说话」分开，换宿主 API 不用动解析逻辑。
 *
 * 状态文件：默认 %USERPROFILE%\.dsh-error-radar\state.json
 *   - 每个日志文件记一个「上次读到的字节偏移」（offsets），重启后接着读；
 *   - 每条报错按签名（sig）去重，记 count / first / last / sample / file / level；
 *   - 写的时候先写同目录临时文件再 rename，避免进程中途挂掉留下半截 JSON。
 *   整个文件是 UTF-8 **无 BOM**（JSON.parse 对 BOM 会直接报错，见 configurations 里的约定）。
 */

import { createHash } from 'node:crypto'
import {
  promises as fsp,
  copyFileSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, sep } from 'node:path'

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** 状态文件结构版本。字段语义变了就 +1，读旧文件时走兼容分支。 */
const STATE_VERSION = 1

/** 单次读一个文件最多读这么多字节：日志可能很大，别一次读爆内存。 */
const MAX_READ_BYTES = 256 * 1024

/** errors 只保留最近 200 个签名，按 last（最后一次出现时间）淘汰最旧的。 */
const MAX_ERRORS = 200

/** offsets 只留 200 个文件，防止日志目录里文件很多时状态文件无限长。 */
const MAX_OFFSETS = 200

/** 宿主日志递归的深度与文件数上限：`%USERPROFILE%\.dsh\logs` 底下按项目分层，一般 2~3 层。 */
const MAX_WALK_DEPTH = 4
const MAX_HOST_LOG_FILES = 100

/** 每条错误样本最多留 200 字（脱敏后）。 */
const SAMPLE_MAX = 200

/** 签名规范化后取前 120 字符再取 sha1 前 12 位。 */
const SIG_TEXT_MAX = 120

/** pending.md 里最多列 50 条，够手修了。 */
const MAX_PENDING = 50

/**
 * 默认配置。
 * 注意：这里只是「没给就用」的兜底，真正生效的值来自 cordis.patch.yml 里这条插件行的
 * config（Plugin Manager 里改的也是它）。代码里不写死，见 README「配置」一节。
 */
export const DEFAULT_CONFIG = Object.freeze({
  enabled: true, // 插件总开关
  autoFix: true, // 出现新报错时是否自动开 agent 会话去修
  maxFixesPerDay: 3, // 每天最多自动开几轮
  minGapMinutes: 30, // 两轮之间至少隔几分钟
  pollSeconds: 30, // 多久巡检一次
  watchHostLogs: true, // 是否也看 %USERPROFILE%\.dsh\logs
  ignorePatterns: Object.freeze([]), // 追加到内置忽略表后面的正则（字符串形式）
})

/**
 * 内置忽略表（正则源码，匹配时一律加 i 忽略大小写）。
 *
 * 为什么要有：宿主每次启动都会稳定报一批环境噪音（ACP/远程域/版本探测失败、风控冷却），
 * 它们不是代码 bug，自动开轮去「修」只会烧钱。命中即：
 *   - 不进 digest 默认清单（只在摘要里报「已知噪音 N 条」）；
 *   - 永远不触发自动修；
 *   - 计数照记（count/last 还在 state.json 里，排障时能翻）。
 * 想临时加规则不用改代码：配置 ignorePatterns 追加。
 */
export const BUILTIN_IGNORE_PATTERNS = Object.freeze([
  '没找到宿主版本号',
  'ACP .*(unavailable|failed)',
  'BINARY_UNAVAILABLE',
  'Antigravity binary error',
  'Remote domain unavailable',
  'webrtc data channel failed',
  'host rpc failed',
])

/**
 * 日志时间戳只精确到秒，插件启动时刻精确到毫秒。判断「first 在插件启动之后」时留 5 秒误差，
 * 免得把启动那一秒里刚写下的真报错误判成历史报错（那种会永远不修）。
 */
const START_TOLERANCE_MS = 5_000


/** 签名判定用的关键词：级别不是 error/warn 时，靠这些词认出「这是条错误」。 */
const KEYWORD_RE = /\[error\]|\[warn\]|error\s*:|exception|\bthrow\b|失败|异常|超时/i

/** DSH 宿主日志的行格式，例如：
 *  `2026-11-25T20:39:11.530Z [WARN] [ds-harness-remote] …`
 */
const HOST_LINE_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?)\s+\[(trace|debug|info|warn|error|fatal)\]\s*(?:\[([^\]\r\n]{1,80})\]\s*)?([\s\S]*)$/i

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function clip(value, max) {
  const s = String(value ?? '')
  if (s.length <= max) return s
  return s.slice(0, Math.max(0, max - 1)) + '…'
}

/** 时间戳字符串 → ISO。解析不了就用现在，宁可时间不准也不让一条报错丢掉。 */
function parseTimestamp(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return new Date().toISOString()
  // 宿主日志是带 Z 的 ISO 时间；Date.parse 认得这种写法。
  const normalized = /^\d{4}-\d{2}-\d{2} \d/.test(raw) ? raw.replace(' ', 'T') : raw
  const ms = Date.parse(normalized)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : new Date().toISOString()
}

function timeOf(iso) {
  const ms = Date.parse(String(iso ?? ''))
  return Number.isFinite(ms) ? ms : 0
}

/** 本地日期键，用来算「今天开了几轮」。 */
function dayKey(ms) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function formatClock(iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '00:00:00'
  const p = (n) => String(n).padStart(2, '0')
  const now = new Date()
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  const clock = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  return sameDay ? clock : `${p(d.getMonth() + 1)}-${p(d.getDate())} ${clock}`
}

function toPosix(p) {
  return String(p ?? '').split(sep).join('/')
}

function emptyState() {
  return {
    version: STATE_VERSION,
    // 首扫基线是否已经建立：false = 这个 state 还是全新的，下一拍扫到的全是「历史报错」。
    // 见 ready() / poll() 里的注释。
    baselineDone: false,
    // offsets[绝对路径] = { offset, updatedAt }
    offsets: {},
    // errors[签名] = 见 addError
    errors: {},
    // fixes = 自动修复预算：{ day: 'YYYY-MM-DD', rounds, lastPromptAt, lastSessionId }
    fixes: { day: '', rounds: 0, lastPromptAt: '', lastSessionId: '' },
  }
}

// ---------------------------------------------------------------------------
// 配置与路径
// ---------------------------------------------------------------------------

/** 把 patch 里给的 config 收成可用的值：坏值不抛，退回默认。 */
export function normalizeConfig(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const pick = (key, fallback) => (source[key] === undefined || source[key] === null ? fallback : source[key])
  const bool = (value, fallback) => {
    if (typeof value === 'boolean') return value
    if (value === 'true') return true
    if (value === 'false') return false
    return fallback
  }
  const int = (value, fallback, min, max) => {
    const n = Number(value)
    if (!Number.isFinite(n)) return fallback
    return Math.min(max, Math.max(min, Math.round(n)))
  }
  return {
    enabled: bool(pick('enabled', DEFAULT_CONFIG.enabled), DEFAULT_CONFIG.enabled),
    autoFix: bool(pick('autoFix', DEFAULT_CONFIG.autoFix), DEFAULT_CONFIG.autoFix),
    maxFixesPerDay: int(pick('maxFixesPerDay', DEFAULT_CONFIG.maxFixesPerDay), DEFAULT_CONFIG.maxFixesPerDay, 0, 100),
    minGapMinutes: int(pick('minGapMinutes', DEFAULT_CONFIG.minGapMinutes), DEFAULT_CONFIG.minGapMinutes, 0, 1440),
    pollSeconds: int(pick('pollSeconds', DEFAULT_CONFIG.pollSeconds), DEFAULT_CONFIG.pollSeconds, 5, 3600),
    watchHostLogs: bool(pick('watchHostLogs', DEFAULT_CONFIG.watchHostLogs), DEFAULT_CONFIG.watchHostLogs),
    // 追加忽略规则：字符串数组，逐条当正则（加 i）编译；编不过的那条跳过并记日志，不影响插件
    ignorePatterns: (() => {
      const value = pick('ignorePatterns', [])
      if (!Array.isArray(value)) return []
      return value
        .map((item) => String(item ?? '').trim())
        .filter(Boolean)
        .slice(0, 50)
    })(),
    // 下面两个不在验收清单里，但自动修需要一个工作目录/预设，给了配置就不用改代码：
    fixCwd: String(pick('fixCwd', '') ?? '').trim(),
    fixPreset: String(pick('fixPreset', '') ?? '').trim(),
  }
}

/**
 * 默认路径。环境变量只用于测试/临时改位置，不是配置项：
 *   DSH_ERROR_RADAR_HOME        状态目录（默认 ~/.dsh-error-radar）
 *   DSH_ERROR_RADAR_HOST_LOGS   宿主日志目录（默认 ~/.dsh/logs）
 */
export function defaultPaths() {
  const home = homedir()
  const stateDir = process.env.DSH_ERROR_RADAR_HOME || join(home, '.dsh-error-radar')
  return {
    stateDir,
    stateFile: join(stateDir, 'state.json'),
    pendingFile: join(stateDir, 'pending.md'),
    hostLogDir: process.env.DSH_ERROR_RADAR_HOST_LOGS || join(home, '.dsh', 'logs'),
  }
}

/** 日志文件在清单里显示成什么名字（绝对路径太长，清单里只留来源）。 */
function labelOf(paths, file) {
  const path = toPosix(file)
  const hostDir = toPosix(paths.hostLogDir)
  if (path.startsWith(`${hostDir}/`)) return `宿主日志 ${path.slice(hostDir.length + 1)}`
  return file.split(/[\\/]/).pop() || file
}

// ---------------------------------------------------------------------------
// 判定与签名
// ---------------------------------------------------------------------------

/**
 * 这一行要不要收。
 * 规则（和任务约定一致）：
 *   - 级别是 error/warn → 收；
 *   - debug/trace → 不收；
 *   - info（以及没有级别的裸行）→ **默认不收**，但行里带「失败/异常/超时/Error:/Exception/throw」这类词就收：
 *     日志里真实错误常被写成 info，全按级别掐掉就漏了。
 */
function shouldCollect(level, message, raw) {
  if (level === 'error' || level === 'fatal' || level === 'warn') return true
  if (level === 'debug' || level === 'trace') return false
  return KEYWORD_RE.test(message) || KEYWORD_RE.test(raw)
}

/** 把一行日志拆成 { ts, level, message }；格式不认识的返回 null 级别，交给关键词判定。 */
function parseLine(raw, file) {
  const line = raw.replace(/\r$/, '')
  if (!line.trim()) return null

  let tsText = ''
  let level = ''
  let message = line

  const host = HOST_LINE_RE.exec(line)
  if (host) {
    tsText = host[1]
    level = host[2].toLowerCase()
    // host[3] 是 [ds-harness-remote] 这种来源标签，不算正文
    message = (host[4] ?? '').trim()
  }

  if (!shouldCollect(level, message, line)) return null

  const normalizedLevel =
    level === 'error' || level === 'fatal'
      ? 'error'
      : level === 'warn'
        ? 'warn'
        : /\[error\]|error\s*:|exception|失败|异常|\bthrow\b/i.test(message)
          ? 'error'
          : 'warn'

  return {
    raw: line,
    ts: parseTimestamp(tsText),
    level: normalizedLevel,
    message,
    file,
    label: '',
  }
}

/**
 * 签名规范化：去掉时间戳、进程号、长数字、路径、UUID 之后，取前 120 字符的 sha1 前 12 位。
 * 为什么按「规范化后的整行」而不是 message：同一类错误常常级别/模块名不同、正文相同，
 * 按整行归一能把这些归到一起，而第一段（时间戳）已经先削掉了。
 */
export function normalizeForSignature(raw) {
  let s = String(raw ?? '')
  // 1) 行首时间戳（两种格式都覆盖，带不带 Z / 毫秒都吃掉）
  s = s.replace(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?\s*/, '')
  // 2) UUID：必须在「长 hex」之前，否则 8-4-4-4-12 会被切成几段
  s = s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ' uuid ')
  // 3) 进程号：pid=1234 / pid: 1234 / [pid 1234]
  s = s.replace(/\bpid\b\s*[=:]?\s*\d+/gi, ' pid ')
  // 4) 长 hex（sha、句柄、request id）
  s = s.replace(/\b[0-9a-f]{12,}\b/gi, ' hex ')
  // 5) Windows 路径（含 UNC）：盘符路径和 \\server\share 都算
  s = s.replace(/\b[A-Za-z]:[\\/][^\s"'<>|]*/g, ' path ')
  s = s.replace(/\\\\[^\s"'<>|]+/g, ' path ')
  // 6) POSIX 路径（行内以 / 开头的片段；排除单个 / 与日期）
  s = s.replace(/(^|\s)\/[^\s"'<>|]*/g, '$1path ')
  // 7) 长数字（端口、毫秒时间戳、计数）：4 位以上就抹掉。短数字（尝试 1/2）保留，
  //    这样「第 1 次失败」和「第 2 次失败」不会被误并成一条。
  s = s.replace(/\d{4,}/g, ' num ')
  s = s.replace(/\s+/g, ' ').trim()
  return s.slice(0, SIG_TEXT_MAX)
}

export function signatureOf(raw) {
  return createHash('sha1').update(normalizeForSignature(raw), 'utf8').digest('hex').slice(0, 12)
}

/** 样本脱敏：去掉时间戳/级别前缀，抹掉 home 目录、token、uuid、超长数字，最多 200 字。 */
export function sanitizeSample(text, max = SAMPLE_MAX) {
  let s = String(text ?? '').replace(/\s+/g, ' ').trim()
  s = s.replace(
    /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s+\[[a-z]+\]\s*(?:\[[^\]]+\]\s*)?/i,
    '',
  )
  const home = homedir()
  if (home) {
    // home 目录换成 ~：样本里出现用户名/完整路径没必要留
    s = s.split(home).join('~')
    s = s.split(toPosix(home)).join('~')
  }
  s = s.replace(/\bsk-[A-Za-z0-9_-]{6,}/g, 'sk-***')
  s = s.replace(/\b(bearer|token|cookie|authorization|api[_-]?key)\b\s*[=:]?\s*[^\s,;"']{4,}/gi, '$1=***')
  s = s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
  s = s.replace(/\d{6,}/g, '<num>')
  if (s.length > max) s = s.slice(0, Math.max(0, max - 1)) + '…'
  return s
}

// ---------------------------------------------------------------------------
// 自动修复预算（纯函数，便于单测）
// ---------------------------------------------------------------------------

/**
 * 这一条现在能不能开一轮自动修。
 * 三道闸：
 *   0. 只修 `level === 'error'`；历史基线（插件首次启动前就在的）、命中内置忽略表的，永不修；
 *      首次出现时间必须在插件本次启动之后（留 START_TOLERANCE_MS 误差，见常量注释）；
 *   1. 今天轮数；
 *   2. 两轮间隔；
 *   3. 同一签名 24 小时内只修一次。
 * @param {object} entry errors[sig]（没有就传 null）
 * @param {number} [startedAt] 本次插件启动时刻；不传就不做「first 在启动之后」的检查（纯函数单测用）
 * @returns {{ok: boolean, why: string, kind?: string}}
 */
export function canAutoFix(state, entry, config, nowMs = Date.now(), startedAt) {
  if (!entry) return { ok: false, why: '没有这条报错', kind: 'unknown' }
  // ---- 闸 0a：warn 只统计，永不自动修（它没有值得开一轮 agent 的明确失败点）
  if (entry.level === 'warn') return { ok: false, why: 'warn 只统计，不自动修', kind: 'warn' }
  // ---- 闸 0b：首扫基线 = 插件第一次跑之前就存在的历史报错，只归档不修
  if (entry.baseline === true) {
    return { ok: false, why: '历史基线报错（插件首次启动前就有），不自动修', kind: 'baseline' }
  }
  // ---- 闸 0c：内置忽略表（ACP/远程域/版本探测这类环境噪音）
  if (entry.ignored === true) return { ok: false, why: '命中忽略表（已知环境噪音），不自动修', kind: 'ignored' }
  // ---- 闸 0d：first 必须在本次启动之后（防止把上次运行留下、还没修的旧条目重新拿去修）
  if (startedAt && timeOf(entry.first) < Number(startedAt) - START_TOLERANCE_MS) {
    return { ok: false, why: '首次出现早于插件本次启动，按历史报错处理', kind: 'baseline' }
  }

  if (!config?.autoFix) return { ok: false, why: 'autoFix 已关闭', kind: 'disabled' }

  const fixes = state?.fixes ?? {}
  const rounds = fixes.day === dayKey(nowMs) ? Number(fixes.rounds) || 0 : 0
  const maxRounds = Number(config.maxFixesPerDay) || 0
  if (rounds >= maxRounds) {
    return { ok: false, why: `今天已经自动修了 ${rounds} 轮，到上限 ${maxRounds} 轮`, kind: 'budget' }
  }

  const lastAt = timeOf(fixes.lastPromptAt)
  const gapMs = (Number(config.minGapMinutes) || 0) * 60_000
  if (lastAt && nowMs - lastAt < gapMs) {
    const mins = Math.max(0, Math.round((nowMs - lastAt) / 60_000))
    return { ok: false, why: `离上一轮只隔了 ${mins} 分钟，至少隔 ${config.minGapMinutes} 分钟`, kind: 'budget' }
  }

  const triedAt = timeOf(entry.fixTriggeredAt)
  if (triedAt && nowMs - triedAt < 24 * 60 * 60_000) {
    return { ok: false, why: '这个签名 24 小时内已经修过一次', kind: 'budget' }
  }
  return { ok: true, why: '' }
}

/** 记一轮「已经开出去」的自动修：预算 + 签名上的 24 小时锁。 */
export function recordFix(state, sig, sessionId, nowMs = Date.now()) {
  const day = dayKey(nowMs)
  if (!state.fixes || state.fixes.day !== day) {
    state.fixes = { day, rounds: 0, lastPromptAt: '', lastSessionId: '' }
  }
  state.fixes.rounds = (Number(state.fixes.rounds) || 0) + 1
  state.fixes.lastPromptAt = new Date(nowMs).toISOString()
  state.fixes.lastSessionId = String(sessionId ?? '')
  const entry = state.errors?.[sig]
  if (entry) {
    entry.fixTriggeredAt = new Date(nowMs).toISOString()
    entry.fixAttempts = (Number(entry.fixAttempts) || 0) + 1
    entry.fixError = ''
  }
}

/** 开轮失败也记一下签名时间：不然每一拍都会重试同一个签名，日志会被刷屏。 */
export function recordFixFailure(state, sig, why, nowMs = Date.now()) {
  const entry = state.errors?.[sig]
  if (!entry) return
  entry.fixTriggeredAt = new Date(nowMs).toISOString()
  entry.fixAttempts = (Number(entry.fixAttempts) || 0) + 1
  entry.fixError = clip(String(why ?? ''), 200)
}

// ---------------------------------------------------------------------------
// 落盘
// ---------------------------------------------------------------------------

/** 先写临时文件再 rename；写不出来只记日志，不抛给调用方。 */
function writeAtomic(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  writeFileSync(tmp, text, { encoding: 'utf8' }) // 字符串写 utf8 = 无 BOM
  try {
    renameSync(tmp, file)
  } catch {
    // Windows 上目标被别的进程短暂占住时 rename 会失败；退回复制，至少不丢状态
    copyFileSync(tmp, file)
    try {
      unlinkSync(tmp)
    } catch {
      /* 临时文件删不掉不影响主流程 */
    }
  }
}

// ---------------------------------------------------------------------------
// 核心：createRadar
// ---------------------------------------------------------------------------

/** 编译忽略表：内置规则 + 配置追加的字符串正则；编不过的那条跳过并记日志。 */
function compileIgnoreMatchers(extra, log) {
  const matchers = []
  for (const source of [...BUILTIN_IGNORE_PATTERNS, ...(Array.isArray(extra) ? extra : [])]) {
    try {
      matchers.push(new RegExp(String(source), 'i'))
    } catch (err) {
      log.warn(`忽略表里有无效正则，已跳过：${String(source).slice(0, 120)}（${String(err?.message ?? err).slice(0, 80)}）`)
    }
  }
  return matchers
}

/**
 * 造一个雷达实例。
 * @param {object} options
 * @param {ReturnType<typeof normalizeConfig>} options.config 已归一化的配置
 * @param {ReturnType<typeof defaultPaths>} options.paths 状态与日志路径
 * @param {object} [options.log] { info, warn, error }；不传就静默（测试用）
 */
export function createRadar(options = {}) {
  const config = options.config ?? normalizeConfig({})
  const paths = options.paths ?? defaultPaths()
  const log = options.log ?? { info() {}, warn() {}, error() {} }

  let state = emptyState()
  let loaded = false
  let loading = null
  let saveChain = Promise.resolve()
  /** 工具输出里要附带的一句话（比如「自动开轮不可用，清单写在…」）。 */
  let notice = ''
  /** 读状态时做了需要落盘的修补（比如把 0.1.0 旧条目补标 baseline），下一拍写回去。 */
  let needsPersist = false
  /** 本次插件启动时刻：自动修只修 first 在这之后的新报错（见 canAutoFix 闸 0d）。 */
  const startedAt = Number(options.startedAt) || Date.now()
  /** 内置忽略表 + 配置追加，编译成 RegExp；坏正则跳过并留日志。 */
  const ignoreMatchers = compileIgnoreMatchers(config.ignorePatterns ?? [], log)

  /** 一条日志是否命中忽略表（大小写不敏感）。 */
  function isIgnoredLine(parsed) {
    const text = `${parsed.raw} ${parsed.message}`
    return ignoreMatchers.some((pattern) => pattern.test(text))
  }

  /** 读状态；坏文件不致命：改名成 .bad 后从空状态开始。 */
  async function ready() {
    if (loaded) return state
    if (loading) return loading
    loading = (async () => {
      let text = ''
      try {
        text = await fsp.readFile(paths.stateFile, 'utf8')
      } catch {
        state = emptyState()
        loaded = true
        return state
      }
      try {
        const parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
        state = sanitizeLoadedState(parsed)
        // state 文件能读出来 = 这个插件以前跑过（哪怕是从 0.1.0 升上来的旧结构），
        // 说明「历史报错」早就在上一次启动时吃过了，这次不能再把它们标成基线。
        state.baselineDone = true
        // 从 0.1.0 升级：旧 state 里的条目没有 baseline 字段，它们正是上一版首扫吃进来的
        // 那批历史报错。统一补标 baseline 归档一次，免得升级后清单里还挂着上百条旧噪音。
        const legacyEntries = Object.values(parsed?.errors ?? {}).some(
          (info) => info && typeof info === 'object' && !('baseline' in info),
        )
        if (legacyEntries) {
          for (const entry of Object.values(state.errors)) entry.baseline = true
          needsPersist = true
        }
      } catch (err) {
        // 半截 JSON（比如上次写盘时断电）会让雷达永远起不来，所以留底后重置
        try {
          await fsp.rename(paths.stateFile, `${paths.stateFile}.bad`)
        } catch {
          /* 连改名都失败就放弃留底 */
        }
        log.warn(`state.json 解析失败，已重置：${String(err?.message ?? err).slice(0, 160)}`)
        state = emptyState()
      }
      loaded = true
      return state
    })()
    return loading
  }

  function sanitizeLoadedState(parsed) {
    const next = emptyState()
    if (!parsed || typeof parsed !== 'object') return next
    if (parsed.offsets && typeof parsed.offsets === 'object') {
      for (const [file, info] of Object.entries(parsed.offsets)) {
        const offset = Number(info?.offset)
        if (!Number.isFinite(offset) || offset < 0) continue
        next.offsets[file] = { offset: Math.round(offset), updatedAt: String(info?.updatedAt ?? '') }
      }
    }
    if (parsed.errors && typeof parsed.errors === 'object') {
      for (const [sig, info] of Object.entries(parsed.errors)) {
        if (!info || typeof info !== 'object' || !/^[0-9a-f]{12}$/.test(sig)) continue
        next.errors[sig] = {
          sig,
          level: info.level === 'error' ? 'error' : 'warn',
          count: Math.max(1, Number(info.count) || 1),
          first: String(info.first ?? ''),
          last: String(info.last ?? ''),
          sample: clip(String(info.sample ?? ''), SAMPLE_MAX),
          file: String(info.file ?? ''),
          label: String(info.label ?? ''),
          fixed: info.fixed === true,
          note: String(info.note ?? ''),
          fixedAt: String(info.fixedAt ?? ''),
          // 首扫基线：插件第一次跑之前就在的历史报错，只归档、不列、不自动修
          baseline: info.baseline === true,
          // 命中内置忽略表的环境噪音：不进默认清单、永不自动修，但计数照记
          ignored: info.ignored === true,
          fixTriggeredAt: String(info.fixTriggeredAt ?? ''),
          fixAttempts: Math.max(0, Number(info.fixAttempts) || 0),
          fixError: String(info.fixError ?? ''),
        }
      }
    }
    const fixes = parsed.fixes
    if (fixes && typeof fixes === 'object') {
      next.fixes = {
        day: String(fixes.day ?? ''),
        rounds: Math.max(0, Number(fixes.rounds) || 0),
        lastPromptAt: String(fixes.lastPromptAt ?? ''),
        lastSessionId: String(fixes.lastSessionId ?? ''),
      }
    }
    return next
  }

  /** 保存（串行排队，避免两处同时写同一个临时文件）。 */
  function save() {
    const snapshot = JSON.stringify(state, null, 2)
    saveChain = saveChain
      .then(() => {
        writeAtomic(paths.stateFile, snapshot)
      })
      .catch((err) => {
        log.warn(`状态写不进去：${String(err?.message ?? err).slice(0, 160)}`)
      })
    return saveChain
  }

  /** 等所有挂起的状态写入落盘（测/关停时用）。 */
  function flush() {
    return saveChain
  }

  // ---- 日志文件发现 -------------------------------------------------------

  async function listHostLogs() {
    const out = []
    async function walk(dir, depth) {
      if (depth < 0 || out.length >= MAX_HOST_LOG_FILES) return
      let entries = []
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true })
      } catch {
        return // 目录不在 = 没开宿主日志，安静跳过
      }
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const item of entries) {
        if (out.length >= MAX_HOST_LOG_FILES) return
        const path = join(dir, item.name)
        if (item.isDirectory()) {
          await walk(path, depth - 1)
        } else if (item.isFile() && /\.log$/i.test(item.name)) {
          out.push(path)
        }
      }
    }
    await walk(paths.hostLogDir, MAX_WALK_DEPTH)
    return out
  }

  async function sources() {
    if (!config.watchHostLogs) return []
    return [...new Set(await listHostLogs())]
  }

  // ---- 增量读 -------------------------------------------------------------

  /**
   * 从一个文件里读「上次偏移之后」的新内容。
   * 只处理到最后一个换行：半行留到下一拍，否则半行会被当成整行、写完换行后又算一次。
   * @returns {Promise<null | {lines: string[], bytes: number}>}
   */
  async function readNewLines(file) {
    let stat
    try {
      stat = await fsp.stat(file)
    } catch {
      return null // 文件不在（比如 .log.1 还没轮转出来）
    }
    if (!stat.isFile()) return null

    const prev = state.offsets[file]
    let offset = prev && Number.isFinite(Number(prev.offset)) ? Number(prev.offset) : 0
    // 文件比记下的偏移还小 = 轮转/截断/换了文件，从头读
    if (offset > stat.size) offset = 0
    if (offset === stat.size) return null

    const want = Math.min(MAX_READ_BYTES, stat.size - offset)
    let chunk = null
    let handle = null
    try {
      handle = await fsp.open(file, 'r')
      const buf = Buffer.allocUnsafe(want)
      const { bytesRead } = await handle.read(buf, 0, want, offset)
      if (bytesRead <= 0) return null
      chunk = buf.subarray(0, bytesRead)
    } catch (err) {
      log.warn(`读日志失败 ${file}：${String(err?.message ?? err).slice(0, 160)}`)
      return null
    } finally {
      if (handle) await handle.close().catch(() => {})
    }

    const lastNewline = chunk.lastIndexOf(0x0a)
    let consumed = 0
    let text = ''
    if (lastNewline < 0) {
      // 一个换行都没有：这行还没写完（正常等下一拍）；但如果已经读满 256KB，
      // 说明是条超长行，整块当一行吃掉，否则永远卡在这里。
      if (chunk.length < MAX_READ_BYTES) return null
      consumed = chunk.length
      text = chunk.toString('utf8')
    } else {
      consumed = lastNewline + 1
      text = chunk.subarray(0, lastNewline + 1).toString('utf8')
    }

    const lines = text.split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].endsWith('\r')) lines[i] = lines[i].slice(0, -1)
    }
    if (lines.length && lines[lines.length - 1] === '') lines.pop()
    // 首次读一个文件时去掉 BOM。BOM 只在文件头出现，offset > 0 时不会再有。
    if (offset === 0 && lines.length && lines[0].charCodeAt(0) === 0xfeff) lines[0] = lines[0].slice(1)

    state.offsets[file] = { offset: offset + consumed, updatedAt: new Date().toISOString() }
    return { lines, bytes: consumed }
  }

  // ---- 收报错 -------------------------------------------------------------

  function addError(sig, parsed, ignored = false) {
    const existing = state.errors[sig]
    if (existing) {
      existing.count = (Number(existing.count) || 0) + 1
      existing.last = parsed.ts
      // 同一个签名既出 warn 又出 error 时按更重的记，清单里别把真错误显示成警告
      if (parsed.level === 'error') existing.level = 'error'
      existing.label = labelOf(paths, parsed.file)
      // 只要有一次命中忽略表，这条就按噪音处理（避免同一类噪音偶尔换个写法漏网）
      if (ignored) existing.ignored = true
      return existing
    }
    const entry = {
      sig,
      level: parsed.level,
      count: 1,
      first: parsed.ts,
      last: parsed.ts,
      sample: sanitizeSample(parsed.message),
      file: parsed.file,
      label: labelOf(paths, parsed.file),
      fixed: false,
      note: '',
      fixedAt: '',
      // 基线/噪音由调用方（poll）按上下文决定：首次扫历史 → baseline，命中忽略表 → ignored
      baseline: false,
      ignored: ignored === true,
      fixTriggeredAt: '',
      fixAttempts: 0,
      fixError: '',
    }
    state.errors[sig] = entry
    return entry
  }

  /** 按 last 淘汰，只留最近 MAX_ERRORS 个签名。 */
  function evictErrors() {
    const sigs = Object.keys(state.errors)
    if (sigs.length <= MAX_ERRORS) return false
    const sorted = sigs.map((sig) => state.errors[sig]).sort((a, b) => timeOf(a.last) - timeOf(b.last))
    const dropped = sorted.slice(0, sigs.length - MAX_ERRORS)
    for (const entry of dropped) delete state.errors[entry.sig]
    log.warn(`报错签名超过 ${MAX_ERRORS} 条，按最后出现时间淘汰了 ${dropped.length} 条`)
    return true
  }

  function pruneOffsets() {
    const files = Object.keys(state.offsets)
    const sorted = files.sort((a, b) => timeOf(state.offsets[a].updatedAt) - timeOf(state.offsets[b].updatedAt))
    for (const file of sorted.slice(0, Math.max(0, files.length - MAX_OFFSETS))) delete state.offsets[file]
  }

  // ---- 巡检 ---------------------------------------------------------------

  /**
   * 巡检一遍：读所有日志的新增部分 → 收报错 → 淘汰 → 落盘。
   * @returns {Promise<{newSigs: object[], bytes: number, files: number}>}
   */
  async function poll() {
    await ready()
    let list = []
    try {
      list = await sources()
    } catch (err) {
      log.warn(`枚举日志目录失败：${String(err?.message ?? err).slice(0, 160)}`)
    }

    const known = new Set(Object.keys(state.errors))
    const newSigs = []
    let bytes = 0
    let files = 0
    let dirty = needsPersist
    needsPersist = false

    for (const file of list) {
      let chunk = null
      try {
        chunk = await readNewLines(file)
      } catch (err) {
        log.warn(`读日志出错 ${file}：${String(err?.message ?? err).slice(0, 160)}`)
        continue
      }
      if (!chunk) continue
      dirty = true
      bytes += chunk.bytes
      if (chunk.lines.length) files += 1

      for (const line of chunk.lines) {
        const parsed = parseLine(line, file)
        if (!parsed) continue
        const sig = signatureOf(parsed.raw)
        const isNew = !state.errors[sig]
        const entry = addError(sig, parsed, isIgnoredLine(parsed))
        if (isNew && !known.has(sig)) {
          known.add(sig)
          newSigs.push(entry)
        }
      }
    }

    // 首扫基线（state 不存在 = 插件第一次跑）：这一拍扫到的所有签名都是历史报错，
    // 标 baseline 只归档。之后 baselineDone 落盘，再出现的就是真·新报错。
    // 注意：即使这一拍一条错都没有也要写 state——这样「第一次跑」的窗口只有这一次，
    // 不会因为第一拍没日志而把十分钟后出现的真报错误标成历史。
    if (!state.baselineDone) {
      for (const entry of Object.values(state.errors)) entry.baseline = true
      state.baselineDone = true
      dirty = true
    }

    if (Object.keys(state.offsets).length > MAX_OFFSETS) {
      pruneOffsets()
      dirty = true
    }
    if (evictErrors()) dirty = true
    if (dirty) await save()
    return { newSigs, bytes, files }
  }

  // ---- 清单 / 标记 --------------------------------------------------------

  function unfixedList() {
    return Object.values(state.errors).filter((entry) => !entry.fixed)
  }

  /** 真正要人管的未修条数：排除历史基线、命中忽略表的环境噪音和 warn。 */
  function visibleUnfixedCount() {
    return Object.values(state.errors).filter((entry) => !entry.fixed && entry.baseline !== true && entry.ignored !== true).length
  }

  /**
   * 给 agent 看的文本清单。
   * 每行：`[sig] ×次数 最后 HH:MM:SS 来源 — 原文`
   * 未修的排前面，最后一行是总计。
   * 默认不列两类：历史基线（baseline，首次启动前的旧报错）和命中忽略表的环境噪音；
   * 基线可以用 includeBaseline 打开，噪音永远不列（只报数量）。
   */
  function digest(args = {}) {
    const limitRaw = Number(args?.limit)
    const limit = Number.isFinite(limitRaw) ? Math.min(50, Math.max(1, Math.round(limitRaw))) : 20
    const onlyUnfixed = args?.onlyUnfixed !== false
    const includeBaseline = args?.includeBaseline === true

    const all = Object.values(state.errors)
    const scope = onlyUnfixed ? all.filter((entry) => !entry.fixed) : [...all]
    // 噪音永远不进清单：它们是环境问题，不是要修的代码 bug
    const noiseCount = all.filter((entry) => entry.ignored === true).length
    // 基线默认归档；打开 includeBaseline 后才进清单
    const baselineHidden = includeBaseline
      ? 0
      : scope.filter((entry) => entry.baseline === true && entry.ignored !== true).length
    const rows = scope.filter(
      (entry) => entry.ignored !== true && (includeBaseline || entry.baseline !== true),
    )
    // 未修 → 非基线 → 最后出现时间倒序：清单开头永远是最该看的新错误
    rows.sort(
      (a, b) =>
        Number(Boolean(a.fixed)) - Number(Boolean(b.fixed)) ||
        Number(Boolean(a.baseline)) - Number(Boolean(b.baseline)) ||
        timeOf(b.last) - timeOf(a.last),
    )

    const visibleUnfixed = rows.filter((entry) => !entry.fixed).length
    const visibleFixed = rows.length - visibleUnfixed
    const summary = []
    if (baselineHidden > 0) summary.push(`另有 ${baselineHidden} 条历史报错已归档。`)
    if (noiseCount > 0) summary.push(`已知噪音 ${noiseCount} 条（命中内置忽略表，未列出）。`)

    if (!rows.length) {
      if (!summary.length) return onlyUnfixed ? '现在没有未修的报错。' : '还没有收到任何报错。'
      // 有归档/噪音、但没有可列的：也要给「最后一行是总计」
      const total = onlyUnfixed
        ? '共 0 条未修。'
        : `共 0 条未修，${visibleFixed} 条已修。`
      return [...summary, notice, total].filter(Boolean).join('\n')
    }

    const shown = rows.slice(0, limit)
    const lines = shown.map((entry) => {
      const fixedMark = entry.fixed ? `（已修${entry.note ? `：${clip(entry.note, 40)}` : ''}）` : ''
      const baselineMark = entry.baseline ? '（历史基线）' : ''
      return `[${entry.sig}] ×${entry.count} 最后 ${formatClock(entry.last)} ${entry.label || '日志'} — ${clip(entry.sample, 120)}${baselineMark}${fixedMark}`
    })

    const truncated = rows.length > shown.length ? `（清单只列前 ${shown.length} 条）` : ''
    const total = onlyUnfixed
      ? `共 ${visibleUnfixed} 条未修${truncated}。`
      : `共 ${visibleUnfixed} 条未修，${visibleFixed} 条已修${truncated}。`

    return [...lines, ...summary, notice, total].filter(Boolean).join('\n')
  }

  /** 把一条标记成已修。不抛：签名不认识就回一句话。 */
  function markFixed(args = {}) {
    const sig = String(args?.sig ?? '').trim().toLowerCase()
    const note = clip(String(args?.note ?? '').trim(), 200)
    if (!sig) return { ok: false, text: '没给签名（sig），没法标记。' }
    const entry = state.errors[sig]
    if (!entry) {
      return { ok: false, text: `没找到签名 ${sig} 的报错，可能已经被新报错挤掉了。` }
    }
    if (entry.fixed) {
      return { ok: true, text: `[${sig}] 之前已经标记过已修了；现在还有 ${visibleUnfixedCount()} 条未修。` }
    }
    entry.fixed = true
    entry.note = note
    entry.fixedAt = new Date().toISOString()
    void save()
    return { ok: true, text: `已把 [${sig}] 标记为已修；现在还有 ${visibleUnfixedCount()} 条未修。` }
  }

  // ---- 自动修复用的查询/记录 ----------------------------------------------

  function shouldAutoFix(sig, nowMs = Date.now()) {
    // 把本次启动时刻传下去：只修 first 在启动之后的新报错（闸 0d）
    return canAutoFix(state, state.errors[sig], config, nowMs, startedAt)
  }

  function recordFixRound(sig, sessionId, nowMs = Date.now()) {
    recordFix(state, sig, sessionId, nowMs)
    void save()
  }

  function recordFixError(sig, why, nowMs = Date.now()) {
    recordFixFailure(state, sig, why, nowMs)
    void save()
  }

  /**
   * 退化路线：宿主没有能开 agent 会话的服务时，把待修清单写成文件，等人/别的会话来捡。
   * 覆盖写而不是追加：文件始终等于「现在还没修的」，不会越滚越长。
   */
  async function writePending(reason) {
    await ready()
    // 待修清单只列「值得人看」的：历史基线（首次启动前的旧报错）和已知噪音都不算任务
    const list = unfixedList()
      .filter((entry) => entry.baseline !== true && entry.ignored !== true)
      .sort((a, b) => timeOf(b.last) - timeOf(a.last))
      .slice(0, MAX_PENDING)
    const lines = [
      '# 报错雷达待修清单',
      '',
      `> 自动开轮不可用：${reason}`,
      `> 生成时间：${new Date().toISOString()}。修完请在会话里调用 errors_mark_fixed 标记签名。`,
      '',
    ]
    if (!list.length) lines.push('现在没有未修的报错。')
    for (const entry of list) {
      lines.push(`- [${entry.sig}] ×${entry.count} 最后 ${formatClock(entry.last)}（${entry.label || '日志'}）`)
      lines.push(`  - 文件：\`${entry.file}\``)
      lines.push(`  - 原文：${clip(entry.sample, 200)}`)
    }
    try {
      writeAtomic(paths.pendingFile, `${lines.join('\n')}\n`)
      return { ok: true, file: paths.pendingFile }
    } catch (err) {
      log.warn(`待修清单写不进去：${String(err?.message ?? err).slice(0, 160)}`)
      return { ok: false, why: String(err?.message ?? err) }
    }
  }

  /** 给工具输出附一句话（比如自动修复不可用的原因）。 */
  function setNotice(text) {
    notice = String(text ?? '').trim()
  }

  return {
    config,
    paths,
    ready,
    poll,
    digest,
    markFixed,
    shouldAutoFix,
    recordFixRound,
    recordFixError,
    writePending,
    setNotice,
    flush,
    // 测试/排障用：直接看内存里的状态（不要拿它改写，写入口是上面这些方法）
    getState: () => state,
  }
}
