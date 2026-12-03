/* ============================================================
 * audio-bus.js —— TTS 播放器打桩（wx.createInnerAudioContext）
 * ------------------------------------------------------------
 * tts.js 每播一段就 new 一个 innerAudioContext：
 *     destroyCtx(); ctx = wx.createInnerAudioContext(); ctx.autoplay = true;
 *     ctx.src = url; ctx.onPlay(...); ctx.onEnded(...); ctx.onError(...);
 * 这里给一个可被用例显式驱动的假播放器：onPlay/onEnded 只在 harness 调用
 * playCurrent()/endCurrent() 时触发，保证「播到第几段」完全确定。
 * 真机上 src 赋值后是异步出声，所以 onPlay 不能在 src setter 里同步回放；
 * 由用例在准备好之后显式 play，与真机时序等价且可复现。
 * ============================================================ */
function createAudioBus() {
  var bus = {
    contexts: [],
    current: null,
    stopCalls: 0,     // ctx.stop() 次数（含 tts 正常收尾 destroyCtx）
    destroyCalls: 0,
    playEvents: [],   // 真正出声的段（含 src）
    endEvents: 0
  };

  bus.create = function () {
    var ctx = {
      _play: null,
      _ended: null,
      _error: null,
      src: '',
      destroyed: false,
      stopped: false,
      played: false,
      obeyMuteSwitch: true,
      autoplay: false,
      onPlay: function (fn) { this._play = fn; },
      onEnded: function (fn) { this._ended = fn; },
      onError: function (fn) { this._error = fn; },
      stop: function () { this.stopped = true; bus.stopCalls++; },
      destroy: function () { this.destroyed = true; bus.destroyCalls++; if (bus.current === this) bus.current = null; }
    };
    // src 是普通属性：tts 在同一 tick 内先赋 src 再注册回调，用例之后才 play
    Object.defineProperty(ctx, 'src', {
      get: function () { return this._src || ''; },
      set: function (v) { this._src = String(v); bus.current = ctx; },
      configurable: true
    });
    bus.contexts.push(ctx);
    return ctx;
  };

  /** 让当前段真正出声（触发 onPlay） */
  bus.playCurrent = function () {
    var c = bus.current;
    if (!c || c.destroyed || c.played) return false;
    c.played = true;
    bus.playEvents.push({ src: c.src });
    if (typeof c._play === 'function') c._play({});
    return true;
  };

  /** 让当前段播完（触发 onEnded，tts 会接着播下一段） */
  bus.endCurrent = function () {
    var c = bus.current;
    if (!c || c.destroyed) return false;
    bus.endEvents++;
    if (typeof c._ended === 'function') c._ended({});
    return true;
  };

  return bus;
}

module.exports = { createAudioBus: createAudioBus };
