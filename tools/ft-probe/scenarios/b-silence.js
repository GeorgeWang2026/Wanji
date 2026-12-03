/* ============================================================
 * 场景 b —— 播报中静音：不误打断
 * ------------------------------------------------------------
 * 期望：播报期间没有任何用户语音 → 不停播、不产生用户话、播完照常回到聆听。
 * 这是 A/a 的对偶：防止「取消暂停收音」之后把环境音/静音误判成插话。
 * ============================================================ */
var REPLY = '今晚早点休息，明天会更精彩。记得照顾好自己的身体，别熬太晚，有事明天再说。';

module.exports = {
  id: 'b',
  title: 'b. 播报中静音 → 不误打断',
  run: function (h) {
    var open = h.openToListening();
    h.check('b0', '开场问候播完 → 进入聆听态', open === 'your_turn', 'your_turn', open);

    h.feedAsr('user_question');
    h.clock.tick(250);
    h.check('b1', '首问已送达通道', h.delivered().indexOf('帮我看看今天的运势') >= 0,
      true, h.delivered().join(' | '));

    h.server.reply(REPLY);
    h.audio.playCurrent();

    var stopsBefore = h.ttsStopCount();
    var deliveredBefore = h.delivered().length;

    // 播报期间：保持静音，推进 1.5s（覆盖尾窗、状态保持等定时器）
    h.clock.tick(1500);

    h.check('b2', '静音期未误触发停播（tts 未被显式停播）',
      h.ttsStopCount() === stopsBefore, stopsBefore, String(h.ttsStopCount()));
    h.check('b3', '静音期没有用户话被送达',
      h.delivered().length === deliveredBefore, deliveredBefore, String(h.delivered().length));
    h.check('b4', '静音期仍维持播报态（未误回到聆听）',
      h.lastState() === 'speaking' || h.lastState() === 'generating',
      'speaking|generating', h.lastState());

    // 播完 → 回到聆听
    h.finishPlayback();
    h.clock.tick(700);
    h.check('b5', '播完后正常回到聆听（your_turn 且收音已恢复）',
      h.lastState() === 'your_turn' && h.asrPaused() === false,
      'your_turn & 收音恢复', h.lastState() + ' & 收音暂停=' + h.asrPaused());

    h.note('静音期时长 1.5s，显式停播次数 ' + stopsBefore + ' → ' + h.ttsStopCount());
    return h.result({ id: 'b', title: this.title });
  }
};
