/* ============================================================
 * fake-plugin.js —— 同声传译插件打桩（WechatSI）
 * ------------------------------------------------------------
 * asr.js 通过 plugin.getRecordRecognitionManager() 拿单例 manager，
 * 绑 onStart/onRecognize/onStop/onError。这里给一个可编程假 manager：
 *   - start(opts)  ：记一次启动，延迟 10ms 触发 onStart（真机 onStart 也是异步的）
 *   - stop()       ：同步触发 onStop（带最近一次 result），让「停→onStop→重开」
 *                    在虚拟时钟下顺序稳定，不制造 pause/resume 的时序竞争
 *   - 用例通过 harness.feedAsr() 直接调 onRecognize/stop，等价于「插件识别到一句」
 * getRecordRecognitionManager 返回单例：与真插件一致（重建走软重建）。
 * ============================================================ */
function createFakePlugin(clock) {
  var manager = null;

  function makeManager() {
    return {
      _recording: false,
      _lastResult: '',
      startCalls: 0,
      stopCalls: 0,
      onStart: null,
      onStop: null,
      onError: null,
      onRecognize: null,
      start: function () {
        this.startCalls++;
        this._recording = true;
        var self = this;
        clock.setTimeout(function () {
          if (self._recording && typeof self.onStart === 'function') self.onStart();
        }, 10);
      },
      stop: function () {
        this.stopCalls++;
        if (typeof this.onStop === 'function') {
          this.onStop({ result: this._lastResult || '', tempFilePath: 'fixtures/audio/_probe-last.wav' });
        }
        this._recording = false;
      },
      error: function (res) {
        if (typeof this.onError === 'function') this.onError(res || { retcode: -1, msg: 'probe error' });
      }
    };
  }

  return {
    getRecordRecognitionManager: function () { if (!manager) manager = makeManager(); return manager; },
    manager: function () { return manager; }
  };
}

module.exports = { createFakePlugin: createFakePlugin };
