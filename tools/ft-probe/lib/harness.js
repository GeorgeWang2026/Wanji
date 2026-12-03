/* ============================================================
 * harness.js —— 协议级驾驶舱
 * ------------------------------------------------------------
 * 把「被测闭环」用确定性的步骤驱动起来：
 *   server.ready()   ：通道 ticketing→connecting→ready（等价 session.ready）
 *   server.reply(t)  ：assistant.start → 多个 delta → assistant.end
 *   finishPlayback() ：把 TTS 队列逐段「出声→播完」直到队列空闲（触发 tts end）
 *   feedAsr(fixture) ：读本地音频夹具 → 注入插件 onRecognize + onStop（等价「识别到一句」）
 * 断言只落在协议层：tts 是否被显式停播、用户话是否送达通道、状态是否回到草稿/聆听态、
 * 收音是否恢复（_asrPaused）——不解析音频、不依赖真实网络。
 * ============================================================ */
function chunkText(text, n) {
  var out = [];
  for (var i = 0; i < text.length; i += n) out.push(text.slice(i, i + n));
  return out;
}

function createHarness(env) {
  var clock = env.clock;
  var events = { states: [], logs: [], aiTexts: [], notices: [], speaking: [], countdowns: [], turns: [], errors: [] };
  var assertions = [];
  var notes = [];

  var h = {};
  h.env = env;
  h.clock = clock;
  h.audio = env.audio;
  h.plugin = env.plugin;
  h.tts = env.tts;
  h.asr = env.asr;
  h.events = events;
  h.ttsStopCalls = [];
  h.ttsEnqueueCalls = [];

  h.check = function (id, desc, pass, expected, actual, detail) {
    assertions.push({ id: id, desc: desc, pass: !!pass, expected: expected, actual: actual, detail: detail || '' });
    return !!pass;
  };
  h.note = function (text) { notes.push(text); };
  h.states = function () { return events.states.map(function (s) { return s.state; }); };
  h.lastState = function () { return events.states.length ? events.states[events.states.length - 1].state : ''; };
  h.hasState = function (name) { return h.states().indexOf(name) >= 0; };
  h.channel = function () { return env.channel.instances[0]; };
  h.delivered = function () { return h.channel().delivered.slice(); };
  h.asrPaused = function () { return !!h.ft._asrPaused; };
  h.ttsStopCount = function () { return h.ttsStopCalls.length; };
  h.ttsEnqueuedTexts = function () { return h.ttsEnqueueCalls.map(function (c) { return c.text; }); };

  h.boot = function () {
    h.ft = env.freeTalk.create({
      onState: function (s) { events.states.push({ t: clock.now(), state: s }); },
      onLog: function (list) { events.logs = list; },
      onSpeaking: function (v) { events.speaking.push({ t: clock.now(), v: v }); },
      onNotice: function (n) { events.notices.push({ t: clock.now(), n: n }); },
      onAiText: function (t) { events.aiTexts.push({ t: clock.now(), text: t }); },
      onCountdown: function (r, tot) { events.countdowns.push({ t: clock.now(), r: r, tot: tot }); },
      onTurn: function (v) { events.turns.push({ t: clock.now(), v: v }); },
      onError: function (e) { events.errors.push({ t: clock.now(), e: String((e && e.message) || e) }); },
      onStatus: function () { /* 录音状态提示：本 harness 不关注 */ },
      onReady: function () { /* session_id 回写：本 harness 不关注 */ },
      onClientEventAck: function () { /* 本 harness 不关注 */ }
    });

    // 观测 tts 的「显式停播」与「交付给播报的文本」——只包一层 spy，不改 tts.js
    var origStop = env.tts.stop;
    var origEnqueue = env.tts.enqueue;
    env.tts.stop = function () {
      h.ttsStopCalls.push({ t: clock.now(), silent: arguments[0] });
      return origStop.apply(env.tts, arguments);
    };
    env.tts.enqueue = function (text, o) {
      h.ttsEnqueueCalls.push({ t: clock.now(), text: String(text || ''), raw: !!(o && o.raw) });
      return origEnqueue.apply(env.tts, arguments);
    };
    return h;
  };

  h.server = {
    ready: function (sid) {
      var ch = h.channel();
      ch.opts.onState('ticketing');
      ch.opts.onState('connecting');
      ch.opts.onState('ready', { session_id: sid || 'probe-session', scenario: 'chat' });
    },
    reply: function (text) {
      var ch = h.channel();
      ch.opts.onState('generating', { scenario: 'chat' });
      chunkText(text, 8).forEach(function (c) { ch.opts.onDelta(c, text, {}); });
      ch.opts.onEnd(text, {});
    },
    interrupt: function (reason) {
      h.channel().opts.onInterrupted({ reason: reason || 'user_barge_in' });
    }
  };

  h.start = function () { h.ft.start(); };

  /** 把 TTS 队列逐段播完，直到 tts 空闲（会触发 tts 'end'） */
  h.finishPlayback = function () {
    var guard = 0;
    while (env.tts.isPlaying() && guard++ < 100) {
      clock.tick(1);
      h.audio.playCurrent();
      h.audio.endCurrent();
    }
    clock.tick(1);
    return guard;
  };

  /** 读本地音频夹具并注入插件：onRecognize（partial）+ onStop（final） */
  h.feedAsr = function (fixtureId) {
    var fx = env.fixtures.byId[fixtureId];
    if (!fx) throw new Error('[ft-probe] 未注册的音频夹具：' + fixtureId);
    env.assertFixtureFile(fx.file);
    var m = env.plugin.manager();
    if (!m) throw new Error('[ft-probe] 录音 manager 尚未创建（asr 还没启动）');
    m._lastResult = fx.transcript;
    if (typeof m.onRecognize === 'function') m.onRecognize({ result: fx.transcript });
    if (typeof m.onStop === 'function') m.stop();
    return fx.transcript;
  };

  /** 开场：start → ready → 等插件 onStart（+10ms）→ 播完问候 → 回聆听 */
  h.openToListening = function () {
    h.start();
    h.server.ready();
    clock.tick(30);          // 触发插件 onStart（10ms）→ 问候开播
    h.finishPlayback();      // 播完问候
    clock.tick(600);         // 尾窗 400ms + 状态复核
    return h.lastState();
  };

  h.result = function (meta) {
    var t0 = events.states.length ? events.states[0].t : clock.now();
    return {
      id: meta.id,
      title: meta.title,
      assertions: assertions,
      notes: notes,
      summary: {
        total: assertions.length,
        passed: assertions.filter(function (a) { return a.pass; }).length,
        failed: assertions.filter(function (a) { return !a.pass; }).length
      },
      timeline: events.states.map(function (s) { return '+' + (s.t - t0) + 'ms ' + s.state; }),
      logLines: env.logs.length
    };
  };

  return h;
}

module.exports = { createHarness: createHarness, chunkText: chunkText };
