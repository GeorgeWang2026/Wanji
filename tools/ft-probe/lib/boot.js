/* ============================================================
 * boot.js —— 把被测模块在 Node 下「跑起来」
 * ------------------------------------------------------------
 * 顺序很关键：
 *   1) 装虚拟时钟（接管 setTimeout/setInterval/Date.now）
 *   2) 装 global.wx / global.requirePlugin（asr 在加载期就会读 wx 打日志）
 *   3) 把 agent-ws.js 从 require 缓存里替换成打桩通道（避免真实换票/网络）
 *   4) require tts / asr / free-talk（free-talk 会复用同一份缓存实例）
 * 只加载「被测仓库自己」的 uniApp/utils，harness 不复制、不改写它们的源码。
 * ============================================================ */
var path = require('path');
var fs = require('fs');

var ROOT = path.resolve(__dirname, '..', '..', '..');            // 仓库根
var UTILS = path.join(ROOT, 'uniApp', 'utils');
var FIXTURES_DIR = path.resolve(__dirname, '..', 'fixtures');

var clockLib = require('./clock.js');
var audioLib = require('./audio-bus.js');
var wxLib = require('./fake-wx.js');
var pluginLib = require('./fake-plugin.js');
var channelLib = require('./fake-channel.js');

/** 采集被测代码的 console 输出：默认不打印（日志量极大），--verbose 时回放 */
function captureConsole() {
  var levels = ['log', 'warn', 'error'];
  var saved = {};
  var lines = [];
  levels.forEach(function (lv) {
    saved[lv] = console[lv];
    console[lv] = function () {
      var parts = [];
      for (var i = 0; i < arguments.length; i++) {
        var a = arguments[i];
        parts.push(typeof a === 'string' ? a : safeStr(a));
      }
      lines.push({ level: lv, text: parts.join(' ') });
    };
  });
  return {
    lines: lines,
    restore: function () { levels.forEach(function (lv) { console[lv] = saved[lv]; }); }
  };
}

function safeStr(a) {
  if (a instanceof Error) return a.message;
  try { return JSON.stringify(a); } catch (e) { return String(a); }
}

function loadFixtures() {
  var manifestPath = path.join(FIXTURES_DIR, 'manifest.json');
  var manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  var byId = {};
  (manifest.fixtures || []).forEach(function (f) { byId[f.id] = f; });
  return { manifest: manifest, byId: byId };
}

function assertFixtureFile(rel) {
  var abs = path.join(FIXTURES_DIR, rel);
  var st;
  try { st = fs.statSync(abs); } catch (e) { throw new Error('[ft-probe] 音频夹具缺失：' + abs); }
  if (!st.size) throw new Error('[ft-probe] 音频夹具为空：' + abs);
  return abs;
}

function boot(opts) {
  opts = opts || {};
  var con = captureConsole();

  var clock = clockLib.createClock();
  var audio = audioLib.createAudioBus();
  var plugin = pluginLib.createFakePlugin(clock);
  var wx = wxLib.createFakeWx(audio, opts);

  clockLib.createClock.onTimerError = function (e) { con.lines.push({ level: 'error', text: 'clock timer error: ' + (e && e.message || e) }); };

  // 1) 全局时钟
  global.setTimeout = function (fn, ms) { return clock.setTimeout.apply(clock, [fn, ms].concat(Array.prototype.slice.call(arguments, 2))); };
  global.setInterval = function (fn, ms) { return clock.setInterval.apply(clock, [fn, ms].concat(Array.prototype.slice.call(arguments, 2))); };
  global.clearTimeout = function (id) { clock.clear(id); };
  global.clearInterval = function (id) { clock.clear(id); };
  Date.now = function () { return clock.now(); };

  // 2) wx / 插件
  global.wx = wx;
  global.requirePlugin = function (name) { return name === 'WechatSI' ? plugin : null; };
  global.uni = global.uni || {};

  // 3) 打桩通道（替换 agent-ws.js）
  var chClass = channelLib.createFakeChannelClass(clock);
  var channelPath = path.resolve(UTILS, 'agent-ws.js');
  var resolved = require.resolve(channelPath);
  require.cache[resolved] = {
    id: resolved,
    filename: resolved,
    loaded: true,
    exports: chClass.FakeAgentChannel,
    children: [],
    paths: []
  };

  // 4) 加载被测模块
  var tts = require(path.join(UTILS, 'tts.js'));
  var asr = require(path.join(UTILS, 'asr.js'));
  var freeTalk = require(path.join(UTILS, 'free-talk.js'));

  return {
    ROOT: ROOT,
    UTILS: UTILS,
    clock: clock,
    audio: audio,
    plugin: plugin,
    wx: wx,
    tts: tts,
    asr: asr,
    freeTalk: freeTalk,
    channel: chClass,
    fixtures: loadFixtures(),
    assertFixtureFile: assertFixtureFile,
    logs: con.lines,
    restoreConsole: con.restore
  };
}

module.exports = { boot: boot, ROOT: ROOT, UTILS: UTILS, FIXTURES_DIR: FIXTURES_DIR };
