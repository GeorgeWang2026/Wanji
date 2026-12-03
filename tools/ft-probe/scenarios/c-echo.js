/* ============================================================
 * 场景 c —— 回录被误判：喇叭回录按 AEC 规则剪除/丢弃
 * ------------------------------------------------------------
 * 期望：播报结束后（回录短窗口内）到达的、与刚播文本「八成相似」的识别结果，
 *       按 AEC 文本规则丢弃，不当作用户话；同一窗口内一句真正的新内容必须放行。
 * 这是 A/a 的护栏：放开收音后，扬声器回录不能反被当成用户插话。
 * ============================================================ */
var REPLY = '今晚早点休息，明天会更好。';
var ECHO = '今晚早点儿休息明天会更好';        // 与已播文本相似度 ≈0.86（插入一个「儿」），非子串
var NEW = '帮我把明天的天气说一下';

function userTexts(logs) {
  return (logs || []).map(function (x) { return x.user || x.userFinal || ''; });
}

module.exports = {
  id: 'c',
  title: 'c. 回录被误判 → 按 AEC 规则剪除',
  run: function (h) {
    var open = h.openToListening();
    h.check('c0', '开场问候播完 → 进入聆听态', open === 'your_turn', 'your_turn', open);

    h.feedAsr('user_question');
    h.clock.tick(250);

    // 助手回复并用已知文本播完（_spokenText 留档 = 「今晚早点休息明天会更好」）
    h.server.reply(REPLY);
    h.finishPlayback();
    h.clock.tick(600);     // 播完尾窗已过，仍在回录短窗口内

    var deliveredBefore = h.delivered().length;
    var stopsBefore = h.ttsStopCount();

    // 喇叭回录：与刚播文本八成相似
    var echoText = h.feedAsr('echo_of_tts');
    h.clock.tick(160);     // 触发日志节流刷新，同时仍在回录窗口内

    h.check('c1', '回录未送达通道（按 AEC 规则丢弃）',
      h.delivered().length === deliveredBefore, deliveredBefore, String(h.delivered().length));
    h.check('c2', '回录未当成用户话上屏', userTexts(h.events.logs).indexOf(echoText) < 0,
      '不含「' + echoText + '」', userTexts(h.events.logs).join(' | '));
    h.check('c3', '回录未误触发停播', h.ttsStopCount() === stopsBefore, stopsBefore, String(h.ttsStopCount()));

    // 同一窗口内的真正新内容：必须放行（规则是相似度判定，不是一律静音）
    h.feedAsr('user_new');
    h.clock.tick(300);
    h.check('c4', '同窗口内的新内容正常送达（未被误杀）',
      h.delivered().indexOf(NEW) >= 0, true, h.delivered().join(' | '));

    h.note('回录文本：' + echoText + '（对已播「今晚早点休息明天会更好」≈0.86 相似）');
    return h.result({ id: 'c', title: this.title });
  }
};
