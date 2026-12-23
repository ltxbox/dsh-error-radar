# dsh-error-radar（报错雷达）

DSH 的 Host-only 插件（无 UI）。盯 DSH 宿主日志，把错误/警告按归一化签名去重成一份清单；
出现**新**签名时，在预算内自动开一轮 agent 会话去定位并修，修完由会话调用 `errors_mark_fixed` 标记。

## 监听什么

| 来源 | 路径 | 行格式 |
|---|---|---|
| 宿主日志 | `%USERPROFILE%\.dsh\logs\**\*.log`（递归，最多 4 层、100 个文件） | `2026-11-25T20:39:11.530Z [WARN] [ds-harness-remote] …` |

Linux / macOS 下的默认路径是 `~/.dsh/logs`；也可以用环境变量 `DSH_ERROR_RADAR_HOST_LOGS` 临时改日志目录。

每个文件记「上次读到的字节偏移」，只读新增部分；单次最多读 256KB；文件变小（轮转/截断）就从头读；
没写完的半行留到下一拍，不会重复计数。宿主日志里的 `[ds-harness-remote]` 这类来源标签只用于显示，
不进签名正文。

## 判定与去重

- 收：级别是 `error`/`warn`/`fatal` 的行；`debug`/`trace` 不收；`info` 默认不收，但行里带
  `Error:`、`Exception`、`throw`、`失败`、`异常`、`超时` 这类词时仍收（日志里真实错误常被写成 info）。
- 签名：去掉时间戳、进程号、UUID、长 hex、路径、4 位以上长数字，取前 120 字符的 sha1 前 12 位。
- 同一签名只留一条，累计 `count`，记第一次/最后一次时间、脱敏后的样本（最多 200 字）、来源文件与级别。
- 清单保留最近 200 个签名，按最后出现时间淘汰。

### 三道「不修」闸（为了不拿环境噪音烧钱）

1. **首扫基线**：`state.json` 不存在 = 插件第一次跑，那一拍扫到的签名全部标 `baseline: true`
   （历史报错只归档）。`errors_digest` 默认不列它们，摘要给「另有 N 条历史报错已归档」，
   传 `includeBaseline: true` 才看得到；**自动修永远不碰基线**，也不修 `first` 早于本次插件启动的条目。
   从 0.1.0 升级上来的旧 `state.json`（条目没有基线标记）会把已有条目按基线归档一次，
   升级后清单里不会还挂着首扫吃进来的那上百条历史。
2. **只修 error**：`warn` 只统计、只在清单里出现，**永不触发自动修**。
3. **内置忽略表**：ACP/远程域/版本探测这类稳定环境噪音按正则忽略，
   命中后**不进默认清单、永不自动修，但计数照记**，摘要给「已知噪音 N 条」。
   内置规则（大小写不敏感）：
   `没找到宿主版本号`、`ACP .*(unavailable|failed)`、`BINARY_UNAVAILABLE`、
   `Antigravity binary error`、`Remote domain unavailable`、`webrtc data channel failed`、`host rpc failed`；
   想追加自己的规则用配置 `ignorePatterns`（正则字符串数组）。

## 工具

| 工具 | 参数 | 说明 |
|---|---|---|
| `errors_digest` | `limit?`（1–50，默认 20）、`onlyUnfixed?`（默认 true）、`includeBaseline?`（默认 false） | 出文本清单，未修排前面，最后一行是未修总数。行格式：`[sig] ×7 最后 04:30:13 宿主日志 … — 原文…`。历史基线默认归档，忽略表命中的噪音永不列出（只报数量） |
| `errors_mark_fixed` | `sig`（必填）、`note?` | 标记已修并记说明/时间 |

两个工具在没有日志、没有目录、读失败时都**不抛**，返回一句人话（如「现在没有未修的报错。」）。

## 自动修复

出现新签名（第一次见到）时：

- 只有 `level === 'error'`、不是历史基线、没命中内置忽略表、且 `first` 在本次插件启动之后的条目
  才会开轮；`warn` 只统计，历史基线只归档，环境噪音只计数。
- 用宿主 `sessionController.create({ cwd })` 开一条会话（工作目录 = 配置 `fixCwd`，默认
  `%USERPROFILE%\.dsh-error-radar\workspace`），`rename` 成 `修报错 <sig>`，再用
  `sessionController.prompt({ mode: 'queue', content: [...] })` 递提示词；
- 提示词写明：哪条签名、来自哪个日志文件、原文是什么，去查清原因并修、改完跑相关测试、
  修完调 `errors_mark_fixed`、不要为了让它消失而关掉检查；
- 预算（只记日志，不硬开）：每天最多 `maxFixesPerDay` 轮、两轮之间至少 `minGapMinutes` 分钟、
  同一签名 24 小时内只修一次。每拍最多开一轮。
- 会话的预设不传，用 profile 配的默认预设（想钉死就配 `fixPreset`）。

**降级**：宿主没有 `sessionController`（或没有 `create`/`prompt`）时，不硬造，改为把当前未修清单
写进 `%USERPROFILE%\.dsh-error-radar\pending.md`，并在日志和 `errors_digest` 末尾说明原因。

## 配置

配置来自 `cordis.patch.yml` 里这条插件行的 `config`（Plugin Manager 里改的也是它），代码里不写死：

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关；关掉后不巡检、不自动修 |
| `autoFix` | `true` | 是否自动开轮修 |
| `maxFixesPerDay` | `3` | 每天最多开几轮 |
| `minGapMinutes` | `30` | 两轮之间至少隔几分钟 |
| `pollSeconds` | `30` | 巡检间隔（5–3600） |
| `watchHostLogs` | `true` | 是否看宿主日志（关掉就没有监听的日志了） |
| `ignorePatterns` | `[]` | 追加到内置忽略表后面的正则（字符串数组，逐条 `new RegExp(s, 'i')`）；命中的只计数、不列、不自动修 |
| `fixCwd` | 空 | 可选：自动修会话的工作目录 |
| `fixPreset` | 空 | 可选：自动修会话用的 agent 预设 |

```yaml
- insert:
    - id: dsh-error-radar
      name: dsh-error-radar
      config:
        enabled: true
        autoFix: true
        maxFixesPerDay: 3
        minGapMinutes: 30
        pollSeconds: 30
        watchHostLogs: true
        ignorePatterns: []
```

## 状态

`%USERPROFILE%\.dsh-error-radar\state.json`（UTF-8 无 BOM）：`offsets`（各日志文件的读偏移）、
`errors`（签名 → 计数/样本/已修标记）、`fixes`（当日自动修轮数、上轮时间）。
写入是先写同目录 `.tmp` 再 rename，进程中途挂掉不会留下半截 JSON；读不出来时留一份 `.bad` 后重置。

## 安装

```powershell
git clone https://github.com/ltxbox/dsh-error-radar.git
```

然后在本机的 Plugin Manager 里装载克隆下来的目录（会改 profile，需要你确认）：

`plugin_manager` → `action: install_bundle`，`target: <克隆下来的目录>`

装完重启 DSH。

## 自测

在包目录下：

```powershell
node test/smoke.mjs
node --check lib/radar.js
node --check lib/index.js
```

## 已知限制与风险

- **误报**：按关键词/级别判定，「超时」「失败」也可能出现在正常信息里，清单会偏多；靠 `errors_mark_fixed` 清。
  环境噪音靠忽略表压，但规则覆盖不到的新噪音仍可能进清单（`ignorePatterns` 可以追加）。
- **首扫**：第一次启动会把现有日志里的历史报错读一遍再归档，`errors_digest` 默认不列（摘要只说数量），
  自动修也不会碰；缺点是历史里真正重要的问题不会自动被修，要人看（`includeBaseline: true`）。
- **日志量**：只读新增部分、单次每文件上限 256KB；日志暴增时会分几拍追平，不会一次读爆内存。
- **成本**：每轮自动修 = 一次完整的 agent 会话（读日志、改代码、跑测试），按默认 3 轮/天封顶；
  会话跑完不会自动结束别的逻辑，修没修好以 `errors_digest` 里那条是否被标记为准。
- **自动修没做的工作**：不保证修对（agent 也可能改错），不改日志级别、不删日志是提示词约定，
  不是强制；真怕它乱改就设 `autoFix: false`，只用清单 + `pending.md`。
- **会话服务**：依赖 `@deepseek-ai/dsh-api-session-controller` 的 Host 服务；没有就退化（见上）。
  本包按 DSH 0.2.x 的接口写，在 0.3.0-rc.4 上实跑可用；升级 DSH 后若 API 变了，表现是退化写 `pending.md`，不会崩。
- 插件不修改 profile 的 `cordis.patch.yml`：配置只读，改配置走 Plugin Manager/用户自己的 patch。

## 许可

MIT，见 [LICENSE](LICENSE)。
