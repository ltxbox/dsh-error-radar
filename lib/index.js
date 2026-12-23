/**
 * index.js —— 报错雷达的插件入口（Host-only，无 UI）。
 *
 * 职责边界：
 *   - 这里的代码只跟 DSH 宿主打交道：`ctx.tools.register` 注册工具、`ctx.effect` 管定时器、
 *     `ctx.get('sessionController')` 开 agent 会话；
 *   - 「怎么读日志、怎么去重、状态怎么落盘」全在 lib/radar.js，那边不依赖宿主，单独能跑。
 *
 * 宿主 API 依据（已安装版本 0.2.2-rc.5 的包源码，不是凭记忆）：
 *   - 工具：`ctx.tools.register(definition)`，definition = { name, description, parameters(JSON Schema),
 *     output: { schema, render }, execute(args, exec) }。
 *     见 @deepseek-ai/dsh-tools/src/contracts.ts 的 ToolDefinition、README「Register a tool」。
 *     这里直接把 parameters 写完整 JSON Schema：registry 不编译它，原样交给 provider
 *     （参考实现 lib/tool.js 的注释也记过这件事）。
 *   - 会话：`ctx.get('sessionController')` 是 @deepseek-ai/dsh-api-session-controller 提供的
 *     Host 服务，`create({ cwd | workspaceId, agentPreset? })` → `{ sessionId }`，
 *     `rename({ sessionId, title })`，`prompt({ requestId, sessionId, mode: 'queue', content }, signal)`。
 *     见该包 src/index.ts 的 SessionController、src/types.ts 的 SessionCreateRequest /
 *     SessionPromptRequest。create 的回执只说「消息被收下」，不代表这一轮跑完。
 *
 * 自动修复的降级：宿主没有 sessionController（profile 没装对应插件、或以后 API 改名）时，
 * 不硬造：把待修清单写进 ~/.dsh-error-radar/pending.md，并把原因写进日志与 errors_digest 的末尾。
 */

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { createRadar, defaultPaths, normalizeConfig } from './radar.js'

/** 插件名：patch 里那条行的 id 与它一致，排障时一眼能对上。 */
export const name = 'dsh-error-radar'

/**
 * 只依赖 tools。
 * **不要**把 sessionController 写进 inject：inject 里缺一个服务，整个插件在加载阶段
 * 就被静默跳过（参考实现 lib/index.js 顶部记过这个坑）。而自动修复只是其中一条功能，
 * 缺了应该退化成 pending.md，不应该连工具一起没了。
 */
export const inject = ['tools']

const TOOL_OUTPUT = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
}

function errorText(err) {
  return String(err?.message ?? err).slice(0, 200)
}

/** 宿主 logger 拿不到就退回 console：日志发不出去也不能影响雷达本身。 */
function makeLogger(ctx) {
  let logger = null
  try {
    if (typeof ctx?.logger === 'function') logger = ctx.logger('dsh-error-radar')
  } catch {
    logger = null
  }
  const write = (level, args) => {
    const text = args
      .map((item) => {
        if (item instanceof Error) return item.stack || item.message
        if (typeof item === 'string') return item
        try {
          return JSON.stringify(item)
        } catch {
          return String(item)
        }
      })
      .join(' ')
    try {
      if (logger && typeof logger[level] === 'function') {
        logger[level](text)
      } else {
        const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log
        fn(`[dsh-error-radar] ${text}`)
      }
    } catch {
      /* ignore */
    }
  }
  return {
    info: (...args) => write('info', args),
    warn: (...args) => write('warn', args),
    error: (...args) => write('error', args),
  }
}

export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  const log = makeLogger(ctx)
  const radar = createRadar({ config, paths: defaultPaths(), log })

  let disposed = false
  let ticking = false
  const cleanups = []

  /** 注册一个资源：优先走 ctx.effect（插件卸载时宿主自动清理），拿不到就自己兜着。 */
  function own(register, label = 'resource') {
    try {
      if (typeof ctx.effect === 'function') {
        ctx.effect(register)
        return
      }
    } catch (err) {
      log.warn(`ctx.effect 注册失败（${label}）：${errorText(err)}`)
    }
    try {
      const cleanup = register()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      else if (cleanup && typeof cleanup.dispose === 'function') cleanups.push(() => cleanup.dispose())
    } catch (err) {
      log.error(`${label} 注册失败：${errorText(err)}`)
    }
  }

  // -------------------------------------------------------------------------
  // 工具：先注册，巡检是异步的，工具不能等它
  // -------------------------------------------------------------------------

  const digestTool = {
    name: 'errors_digest',
    description:
      '报错雷达的清单：把日志里的错误/警告按签名去重后列出来，未修的排前面，最后一行是未修总数。' +
      '同一签名重复出现只算一条并累计次数。插件首次启动前就存在的历史报错默认归档不列；' +
      '命中内置忽略表的环境噪音（ACP/远程域/版本探测等）永远不列，只在摘要里报数量。' +
      '想确认「现在有没有要处理的报错」时用它。',
    parameters: {
      type: 'object',
      properties: {
        limit: {
          type: 'number',
          minimum: 1,
          maximum: 50,
          description: '最多列几条，默认 20',
        },
        onlyUnfixed: {
          type: 'boolean',
          description: '只列未修的，默认 true；想看已修的历史记录时传 false',
        },
        includeBaseline: {
          type: 'boolean',
          description: '把插件首次启动前就存在的历史报错也列出来，默认 false（只归档、只报数量）',
        },
      },
      additionalProperties: false,
    },
    output: TOOL_OUTPUT,
    async execute(args) {
      try {
        await radar.ready()
        const text = radar.digest(args ?? {})
        return { ok: true, text }
      } catch (err) {
        // 工具里绝不抛：读不到日志/状态就回一句人话
        return { ok: false, text: `读取报错清单失败：${errorText(err)}` }
      }
    },
  }

  const markFixedTool = {
    name: 'errors_mark_fixed',
    description:
      '把报错雷达里的一条报错标记为已修，并记一句说明。修完报错后调用它，清单里就不会再出现这一条。',
    parameters: {
      type: 'object',
      properties: {
        sig: {
          type: 'string',
          description: '报错签名：errors_digest 清单每行方括号里那 12 位十六进制',
        },
        note: {
          type: 'string',
          description: '可选：一句话说明怎么修的（最多 200 字），会记在状态里',
        },
      },
      required: ['sig'],
      additionalProperties: false,
    },
    output: TOOL_OUTPUT,
    async execute(args) {
      try {
        await radar.ready()
        const result = radar.markFixed(args ?? {})
        return { ok: Boolean(result?.ok), text: String(result?.text ?? '已处理。') }
      } catch (err) {
        return { ok: false, text: `标记失败：${errorText(err)}` }
      }
    },
  }

  own(() => ctx.tools.register(digestTool), 'errors_digest')
  own(() => ctx.tools.register(markFixedTool), 'errors_mark_fixed')

  // -------------------------------------------------------------------------
  // 自动修复：开一轮 agent 会话
  // -------------------------------------------------------------------------

  /** 取 sessionController；没有就是 undefined（不抛）。strict 传 false 是给旧宿主留余地。 */
  function getSessionController() {
    try {
      if (typeof ctx.get === 'function') return ctx.get('sessionController', false) ?? null
      return ctx.sessionController ?? null
    } catch {
      return null
    }
  }

  /** 自动修会话的工作目录：配置 fixCwd > 状态目录下的 workspace（不往用户别的目录里写）。 */
  function fixCwd() {
    return config.fixCwd || join(radar.paths.stateDir, 'workspace')
  }

  /**
   * 给修报错的会话写提示词。
   * 任务给定的几句必须原样在：发现什么、来自哪、去查清原因并修、跑测试、修完标记、别关检查。
   */
  function fixPrompt(entry) {
    return [
      `报错雷达发现新报错：${entry.sig}，来自 ${entry.file}，原文：${entry.sample}。去查清原因并修，改完跑相关测试；修完调用 errors_mark_fixed 标记。不要为了让它消失而关掉检查。`,
      '',
      `这条签名累计出现 ${entry.count} 次，第一次 ${entry.first}，最后一次 ${entry.last}。`,
      '',
      '工作方式（按这个顺序来）：',
      '1. 先调用 errors_digest 看完整清单，同一类报错可能已经有好几条。',
      `2. 日志原文在 \`${entry.file}\`（按这个路径去读上下文；日志可能已轮转，轮转文件是同目录的 .log.1 / .log.2）。`,
      '3. 顺着日志里的模块、函数名找到产生这条日志的代码，确认根因再改；改完跑相关测试（没有现成测试就跑 node --check 或写最小复现验证）。',
      `4. 修好后调用 errors_mark_fixed({ sig: '${entry.sig}', note: '一句话说明怎么修的' })。`,
      '5. 修不动、或者根因不在你能改的范围内，就停下来说明卡在哪，不要改日志级别、不要删日志、不要放宽检查让它不再出现。',
    ].join('\n')
  }

  /**
   * 真的开一轮：create 会话 → rename → prompt。
   * @returns {Promise<{ok: boolean, degraded?: boolean, why?: string, sessionId?: string}>}
   *   degraded=true 表示宿主根本没给这个能力，调用方应该退化成 pending.md。
   */
  async function openFixRound(entry) {
    const controller = getSessionController()
    if (!controller || typeof controller.create !== 'function') {
      return { ok: false, degraded: true, why: '宿主没有 sessionController.create，开不了 agent 会话' }
    }
    if (typeof controller.prompt !== 'function') {
      return { ok: false, degraded: true, why: '宿主没有 sessionController.prompt，会话开了提示词也递不进去' }
    }

    const cwd = fixCwd()
    try {
      mkdirSync(cwd, { recursive: true })
    } catch {
      /* 目录建不出来就交给 create 报错，报错信息比这里猜的准 */
    }

    let sessionId = ''
    try {
      // 预设不传 = 用这个 profile 配置的默认预设（SessionCreateRequest.agentPreset 的语义）
      const request = config.fixPreset ? { cwd, agentPreset: config.fixPreset } : { cwd }
      const created = await controller.create(request)
      sessionId = String(created?.sessionId ?? created?.id ?? '')
    } catch (err) {
      return { ok: false, why: `create 会话失败：${errorText(err)}` }
    }
    if (!sessionId) return { ok: false, why: 'create 返回了但没有 sessionId' }

    // 会话名让人一眼看出这是雷达开的，不是他自己开的
    if (typeof controller.rename === 'function') {
      await Promise.resolve()
        .then(() => controller.rename({ sessionId, title: `修报错 ${entry.sig}` }))
        .catch(() => {}) // 改名失败不影响修
    }

    try {
      const request = {
        requestId: `error-radar-${entry.sig}-${Date.now()}`,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: fixPrompt(entry) }],
      }
      const accepted = controller.prompt(request, new AbortController().signal)
      // prompt 正常情况下「被收下」就 resolve；老宿主可能整轮跑完才 resolve。
      // 等整轮会把插件挂住，所以最多等 8 秒，之后按已收下处理。
      const settle = Promise.resolve(accepted).then(
        () => 'accepted',
        (err) => `error:${errorText(err)}`,
      )
      let timer = null
      const late = new Promise((resolve) => {
        timer = setTimeout(() => resolve('pending'), 8000)
        timer.unref?.()
      })
      const result = await Promise.race([settle, late])
      if (timer) clearTimeout(timer)
      if (String(result).startsWith('error:')) {
        return { ok: false, why: `prompt 被拒：${String(result).slice(6)}`, sessionId }
      }
    } catch (err) {
      return { ok: false, why: `prompt 失败：${errorText(err)}`, sessionId }
    }

    return { ok: true, sessionId }
  }

  /** 日志里 skip 原因的中文短名：一行摘要比逐条 warn 好读，也不刷日志。 */
  const SKIP_LABEL = {
    warn: 'warn 只统计',
    baseline: '历史基线',
    ignored: '已知噪音',
    budget: '超出预算',
    disabled: 'autoFix 关闭',
    unknown: '未知',
  }

  /**
   * 出现新签名时的处理：只给「该修的」开轮，别的只记日志。
   * 每拍最多开一轮：一轮 agent 要读日志、定位、改代码、跑测试，开多了只会互相踩。
   *
   * 不修的三类（闸在 radar.shouldAutoFix 里，这里只负责汇总日志）：
   *   - warn（只统计）；历史基线（首次启动前的旧报错）；命中内置忽略表的环境噪音。
   */
  async function handleNewSigs(list) {
    if (!config.autoFix) {
      log.info(`发现 ${list.length} 条新报错，但 autoFix 已关闭，只进清单不自动修`)
      return
    }

    const skipped = new Map()
    let chosen = null
    for (const entry of list) {
      const gate = radar.shouldAutoFix(entry.sig)
      if (gate.ok) {
        chosen = entry
        break
      }
      const kind = gate.kind || 'unknown'
      skipped.set(kind, (skipped.get(kind) || 0) + 1)
      // 预算类（每天轮数/间隔/24 小时）要求「超了只记日志」：原因写全，别只写个数
      if (kind === 'budget') log.info(`[autoFix] 不修 ${entry.sig}：${gate.why}`)
    }

    const skipText = [...skipped.entries()]
      .map(([kind, count]) => `${SKIP_LABEL[kind] ?? kind} ${count}`)
      .join('、')
    if (skipText) log.info(`[autoFix] 本轮跳过 ${skipText}`)
    if (!chosen) return

    const result = await openFixRound(chosen)
    if (result.ok) {
      radar.recordFixRound(chosen.sig, result.sessionId)
      log.info(`[autoFix] 已开一轮修 ${chosen.sig}（会话 ${result.sessionId}）`)
      return
    }
    // 失败也记下签名时间：不然每一拍都会重试同一条，日志会被刷屏
    radar.recordFixError(chosen.sig, result.why ?? '未知原因')
    if (result.degraded) {
      const written = await radar.writePending(result.why ?? '宿主没有自动开轮能力')
      radar.setNotice(`自动修复不可用（${result.why ?? '宿主没有 sessionController'}）；待修清单写在 ${radar.paths.pendingFile}`)
      log.warn(`[autoFix] 退化成待修清单（${result.why ?? '未知原因'}）→ ${written?.file ?? radar.paths.pendingFile}`)
      return
    }
    log.error(`[autoFix] 开轮失败 ${chosen.sig}：${result.why ?? '未知原因'}`)
  }

  /** 一拍巡检。正在跑就跳过这一拍，不排队（30 秒后还有下一拍）。 */
  async function tick() {
    if (disposed || ticking) return
    ticking = true
    try {
      await radar.ready()
      const result = await radar.poll()
      if (result.newSigs.length) {
        // 首扫可能一次上百条，别把签名全铺进一行日志
        const shown = result.newSigs.slice(0, 5).map((entry) => entry.sig).join('、')
        const more = result.newSigs.length > 5 ? '…' : ''
        log.info(`新报错 ${result.newSigs.length} 条：${shown}${more}`)
        await handleNewSigs(result.newSigs)
      }
    } catch (err) {
      log.warn(`巡检失败：${errorText(err)}`)
    } finally {
      ticking = false
    }
  }

  // -------------------------------------------------------------------------
  // 启动与关停
  // -------------------------------------------------------------------------

  let timerHandles = null

  function stopTimer() {
    if (timerHandles) {
      try {
        clearTimeout(timerHandles.first)
      } catch {
        /* ignore */
      }
      try {
        clearInterval(timerHandles.interval)
      } catch {
        /* ignore */
      }
      timerHandles = null
    }
  }

  function startTimer() {
    // 第一拍推迟 2 秒：别跟宿主启动抢 IO；之后按 pollSeconds 巡检。
    const first = setTimeout(() => {
      void tick()
    }, 2000)
    first.unref?.()
    const interval = setInterval(() => {
      void tick()
    }, config.pollSeconds * 1000)
    interval.unref?.()
    timerHandles = { first, interval }
    // 真正的清理入口：插件卸载时 ctx.effect 会调这个 disposer
    own(() => () => stopTimer(), 'timer')
  }

  async function boot() {
    await radar.ready()
    if (disposed) return
    // 自动修复能力启动时探一次，把原因也写进 errors_digest 的末尾（他/agent 看清单就知道）
    const controller = getSessionController()
    if (!controller || typeof controller.create !== 'function') {
      radar.setNotice(
        `自动修复不可用（宿主没有 sessionController.create）；新报错会写进 ${radar.paths.pendingFile}。`,
      )
      log.warn('宿主没有 sessionController.create：自动开轮不可用，新报错只写待修清单')
    }
    startTimer()
    log.info(
      `启动：每 ${config.pollSeconds}s 巡检，autoFix=${config.autoFix ? '开' : '关'}` +
        `（每天最多 ${config.maxFixesPerDay} 轮、间隔 ${config.minGapMinutes} 分钟），状态目录 ${radar.paths.stateDir}`,
    )
  }

  function shutdown() {
    if (disposed) return
    disposed = true
    stopTimer()
    for (const cleanup of cleanups.splice(0)) {
      try {
        cleanup()
      } catch {
        /* 关停时任何清理失败都不该往外抛 */
      }
    }
    // 关停前把状态落盘（有挂起写入时等它；没有就立刻返回）
    void radar.flush().catch(() => {})
  }

  try {
    ctx.on?.('dispose', shutdown)
  } catch (err) {
    log.warn(`dispose 钩子没挂上：${errorText(err)}`)
  }

  if (!config.enabled) {
    // 总开关关掉：不读日志、不起定时器。工具已在上面注册，但清单是空的/只读历史，
    // 这是有意为之——从会话里仍能看到「插件被停用」，而不是像没装过一样。
    log.info('enabled=false：不巡检、不自动修复')
    return { dispose: shutdown }
  }

  boot().catch((err) => log.error(`启动失败：${errorText(err)}`))

  // 宿主不一定 await apply；返回一个 dispose 也让手动卸载时能收干净（和 ctx.on('dispose') 互不冲突）
  return { dispose: shutdown }
}
