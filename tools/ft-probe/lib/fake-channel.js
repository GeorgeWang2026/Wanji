/* ============================================================
 * fake-channel.js —— 智能体文本通道打桩（替代 agent-ws.js）
 * ------------------------------------------------------------
 * free-talk 只通过这一层与「服务端」说话：
 *   出方向：pushFragment(text) / flushNow() / sendEvent() / stop() / isActive() / sessionId
 *   入方向：onState / onDelta / onEnd / onInterrupted / onNotice / onError（由 harness.server 驱动）
 * 出方向落在本地记录（delivered），就是「用户话有没有送达」的协议级判据。
 * 合并窗口按 agent-ws 的真实口径（200ms）用虚拟时钟实现。
 * ============================================================ */
function createFakeChannelClass(clock) {
  var instances = [];

  function FakeAgentChannel(opts) {
    opts = opts || {};
    this.opts = opts;
    this.sessionId = opts.sessionId || '';
    this.active = false;
    this.delivered = [];   // 已送达服务端的用户文本（协议级「送达」判据）
    this.sendEvents = [];
    this._frag = '';
    this._flushTimer = null;
    instances.push(this);
  }

  FakeAgentChannel.prototype.start = function () { this.active = true; };

  FakeAgentChannel.prototype.isActive = function () {
    return this.active && !!this.sessionId || this.active;
  };

  FakeAgentChannel.prototype.pushFragment = function (text) {
    var t = String(text || '').trim();
    if (!t) return;
    this._frag = this._frag ? (this._frag + t) : t;
    var self = this;
    if (this._flushTimer) clock.clear(this._flushTimer);
    this._flushTimer = clock.setTimeout(function () { self._flushTimer = null; self._flush(); }, 200);
  };

  FakeAgentChannel.prototype._flush = function () {
    var t = String(this._frag || '').trim();
    this._frag = '';
    if (!t) return;
    this.delivered.push(t);
    if (typeof this.opts.onUserText === 'function') { try { this.opts.onUserText(t); } catch (e) { /* 忽略 */ } }
  };

  FakeAgentChannel.prototype.flushNow = function () {
    if (this._flushTimer) { clock.clear(this._flushTimer); this._flushTimer = null; }
    this._flush();
  };

  FakeAgentChannel.prototype.sendEvent = function (name, data) {
    this.sendEvents.push({ name: name, data: data || null });
    return true;
  };

  FakeAgentChannel.prototype.stop = function () { this.active = false; };

  return { FakeAgentChannel: FakeAgentChannel, instances: instances };
}

module.exports = { createFakeChannelClass: createFakeChannelClass };
