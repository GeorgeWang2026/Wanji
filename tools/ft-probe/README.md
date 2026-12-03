# ft-probe —— 自由对话「播报中可被打断」协议级验证 harness

被验对象：小程序端自由对话链路 `uniApp/utils/{free-talk,asr,tts}.js`。
用**本地音频夹具**在 Node 下把这三个模块跑起来（打桩 `wx` / WechatSI 插件 /
`innerAudioContext` / `agent-ws` 通道），断言闭环的**协议输出**：

- 是否调用 TTS 停播（`tts.stop`）；
- 该句是否被当作用户话**送达**通道（`pushFragment` / `flushNow` → `delivered`）；
- 状态是否回到聆听（`your_turn`）且收音已恢复（`_asrPaused === false`）。

> 硬边界：AEC 回录规则（「TTS 文本留档、回录八成相似即丢弃」）作为护栏一并验证——
> 放开收音后，喇叭回录**不能**反被当成用户插话（见场景 c）。

## 为什么放在 `tools/ft-probe/`（而不是 `tests/`）

项目里没有 `tests/` 之外的自动测试目录；`tests/` 由项庄/范增建语音用例使用，
本 harness 与之隔离，落在独立路径 `tools/ft-probe/`，只增不改被测文件。

## 目录

```
tools/ft-probe/
├── run.js                    # 入口（全量 / 单场景 / --verbose / --json / --allow-fail）
├── baseline.json             # 基线（改动前）三场景结果快照（JSONL）
├── lib/
│   ├── clock.js              # 虚拟时钟：接管 setTimeout/setInterval/Date.now，tick(ms) 精确推进
│   ├── boot.js               # 装全局 → 替换 agent-ws → require tts/asr/free-talk
│   ├── fake-wx.js            # wx 打桩（storage / 系统信息 / 权限 / innerAudioContext）
│   ├── audio-bus.js          # TTS 播放器打桩（显式驱动 onPlay/onEnded）
│   ├── fake-plugin.js        # WechatSI 打桩（getRecordRecognitionManager → 可编程 manager）
│   ├── fake-channel.js       # agent-ws 打桩（出方向落 delivered，入方向由 harness 驱动）
│   └── harness.js            # 驾驶舱：server.ready/reply、finishPlayback、feedAsr、断言收集
├── scenarios/
│   ├── a-barge-in.js         # a. 播报流里插一句指令 → 被打断
│   ├── b-silence.js          # b. 播报中静音 → 不误打断
│   └── c-echo.js             # c. 回录被误判 → 按 AEC 规则剪除
└── fixtures/
    ├── make-wav.js           # 生成本地音频夹具 + manifest.json
    ├── manifest.json         # 夹具索引：音频文件 ↔ 期望转写（transcript）
    └── audio/*.wav           # 本地音频文件（离线占位；换真机录音时直接替换）
```

## 怎么跑

在本仓库任意分支（含后续陈平 `free-talk/asr`、韩信 `tts` 的分支）根目录：

```sh
node tools/ft-probe/run.js              # 跑三场景，出对照报告（有失败时退出码 1）
node tools/ft-probe/run.js --verbose    # 附带被测代码的 console 日志（默认静音）
node tools/ft-probe/run.js --json       # 每场景一行 JSON（机器可读）
node tools/ft-probe/run.js --allow-fail # 有失败也返回 0（基线对照用）
node tools/ft-probe/run.js --scenario a # 只跑场景 a（调试用）

# 需要重新生成占位音频（一般不必，wav 已入库）：
node tools/ft-probe/fixtures/make-wav.js
```

无第三方依赖，仅用 Node 内置模块（`node v23` 验证通过）；每个场景在独立子进程运行，
保证 `tts/asr` 的模块级单例在场景之间零串扰；输出确定性（连续两次运行字节级一致）。

## 三场景与断言

| 场景 | 期望行为 | 断言（协议层） |
| --- | --- | --- |
| **a. 播报流里插一句指令** | 用户开口一句即打断：停播、该句当用户话送达、回到聆听 | `a4` 打断句送达通道；`a5` TTS 被显式停播；`a6` 打断后 `your_turn` 且收音恢复 |
| **b. 播报中静音** | 不误打断 | `b2` 无停播；`b3` 无用户话送达；`b4` 维持播报态；`b5` 播完回聆听 |
| **c. 回录被误判** | 喇叭回录按 AEC 规则丢弃；同窗口内真新内容放行 | `c1` 回录未送达；`c2` 回录未上屏；`c3` 未误触发停播；`c4` 新内容正常送达 |

场景 a 是「播报中可被打断」的核心判据；b/c 是放开收音后的两条护栏（不误打断、不误吞回录）。

## 基线结果（改动前，HEAD `cc31787` = `origin/main`）

运行：`node tools/ft-probe/run.js`（完整快照见 `baseline.json`）

```
场景 a. 播报流里插一句指令 → 被打断            5/7 通过
  [FAIL] a4 打断句被当作用户话送达通道   实际 = 未送达（仅首问）
  [FAIL] a5 播报被打断（tts 被显式停播）  实际 = 0 次
场景 b. 播报中静音 → 不误打断                6/6 通过
场景 c. 回录被误判 → 按 AEC 规则剪除          5/5 通过
合计: 16/18 通过（2 条未通过）
```

**结论（改动前）**：基线在播报一开始就调 `asr.pauseContinuous` 暂停收音（主防线），
播报期间到达的识别结果被整段丢弃 —— 所以插话**收不到**：既不打断（a5 不过）、
也不送达（a4 不过）。场景 b、c 在基线上是通过的（静音本就不会打断；回录在暂停期或回录窗口内
也会被丢弃）。对照改动后：a4/a5 应从 FAIL 转 PASS，且 b、c 不得回退。

## 打桩与时间模型

- **虚拟时钟**：`free-talk/asr/tts` 全是定时器驱动（尾窗 400ms、状态保持 500ms、
  播报暂停守卫 15s、录音停滞窗口 3~10s…）。harness 接管 `setTimeout/setInterval/Date.now`，
  用 `clock.tick(ms)` 精确推进，定时器按「到期时刻→序号」稳定触发，用例秒级、可复现。
- **通道打桩**：`agent-ws.js` 从 `require.cache` 替换为本地桩。出方向（用户文本）落到
  `channel.delivered`，即「送达」判据；入方向（`onState/onDelta/onEnd/onInterrupted`）
  由 `harness.server` 驱动，等价服务端。真实网络一律禁止（未打桩的 `wx.connectSocket/request` 会抛错）。
- **插件打桩**：`requirePlugin('WechatSI')` 返回可编程 manager；`feedAsr(fixture)` 读本地
  `.wav`（校验文件存在）后调 `onRecognize`（partial）+ `onStop`（final），等价「插件识别到一句」。
- **播放器打桩**：`wx.createInnerAudioContext` 返回可显式驱动的假 ctx；
  `audio.playCurrent()` 触发 `onPlay`（出声），`audio.endCurrent()` 触发 `onEnded`（播完）。
- **无侵入观测**：只对 `tts.stop` / `tts.enqueue` 包一层 spy（运行时包装导出属性，
  不改 `tts.js` 源码），用于判定「是否被显式停播」与「交给播报的文本」。

## 局限（诚实说明）

- **离线无 ASR 引擎**：harness 不解析音频内容。`.wav` 是真实存在的本地音频文件，
  `manifest.json` 的 `transcript` 是该音频在同声传译插件下的期望转写，由 harness 注入插件回调。
  换真机时用真实录音替换 `.wav`、真实转写写进 `transcript`，用例代码不变 —— 驱动口始终是「本地音频文件」。
- 断言停在协议层，不校验音频波形、不校验 TTS 合成质量、不校验服务端行为。

## 与后续分支联跑（改动后）

等陈平（`free-talk.js + asr.js`）、韩信（`tts.js`）的分支落地后：

```sh
git fetch origin
git checkout <陈平或韩信的分支，或把两人改动合到同一分支>
node tools/ft-probe/run.js      # 期望：18/18 通过
```

同一套 harness、同一批夹具、同样的断言；把 `run.js --json` 结果与 `baseline.json` 对照，
即可给出「改动前 vs 改动后」的三场景结果。

## 约束遵守

- 只新增 `tools/ft-probe/**`，不改 `uniApp/utils/free-talk.js|asr.js|tts.js` 逻辑。
- 不碰 `tests/`（项庄/范增的语音用例），不碰 `wanji-agent` 仓库。
- 本地无 `gh` 登录，交付只到分支。
