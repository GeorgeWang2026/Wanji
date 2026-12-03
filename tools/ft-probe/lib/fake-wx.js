/* ============================================================
 * fake-wx.js —— 小程序 API 打桩（wx / requirePlugin）
 * ------------------------------------------------------------
 * 只覆盖被测三件（free-talk / asr / tts）真正碰到的面：
 *   - storage        ：登录态（api.getToken）、接口地址覆盖（env）
 *   - getSystemInfoSync / getSetting ：asr 加载时的排障日志
 *   - createInnerAudioContext      ：TTS 播放器（交给 audio-bus）
 * 网络/录音真链路（connectSocket / request / getRecorderManager / uploadFile）
 * 一律显式抛错：本 harness 是协议级验证，不能靠真实网络蒙混过关。
 * ============================================================ */
function createFakeWx(audioBus, opts) {
  opts = opts || {};
  var store = Object.assign({
    qimen_token: 'probe-token',
    qimen_uid: 'u-probe',
    qimen_uname: '探测账号'
  }, opts.storage || {});

  function mustNot(name) {
    return function () {
      throw new Error('[ft-probe] 未打桩的 wx.' + name + ' 被调用了：协议级 harness 不允许真实网络/录音链路');
    };
  }

  return {
    getStorageSync: function (k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : ''; },
    setStorageSync: function (k, v) { store[k] = v; },
    removeStorageSync: function (k) { delete store[k]; },
    getSystemInfoSync: function () {
      return { platform: 'devtools', system: 'ft-probe/node', SDKVersion: '3.2.0', version: '8.0.5' };
    },
    getSetting: function (o) {
      try { o.success({ authSetting: { 'scope.record': true } }); } catch (e) { /* 忽略 */ }
    },
    createInnerAudioContext: function () { return audioBus.create(); },
    connectSocket: mustNot('connectSocket'),
    request: mustNot('request'),
    uploadFile: mustNot('uploadFile'),
    getRecorderManager: mustNot('getRecorderManager')
  };
}

module.exports = { createFakeWx: createFakeWx };
