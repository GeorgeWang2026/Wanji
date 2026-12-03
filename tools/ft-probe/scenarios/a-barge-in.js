/* ============================================================
 * 场景 a —— 播报流里插一句指令（barge-in）
 * ------------------------------------------------------------
 * 期望：播报期间用户开口一句即打断 → 停播、该句被当作用户话送达、随后回到聆听。
 * 基线（暂停收音为主防线）预期：播报开始就 asr.pauseContinuous，
 * 播报期到达的识别结果被整段丢弃 → 不打断、不送达（a4/a5 不过）。
 * ============================================================ */
var REPLY = '今晚早点休息，明天会更精彩。记得照顾好自己的身体，别熬太晚，有事明天再说。';
var BARGED = '等一下先别说了';

module.exports = {
  id: 'a',
  title: 'a. 播报流里插一句指令 → 被打断',
  run: function (h) {
    var open = h.openToListening();
    h.check('a0', '开场问候播完 → 进入聆听态', open === 'your_turn', 'your_turn', open);

    // 用户先问一句，触发一轮回复
    h.feedAsr('user_question');
    h.clock.tick(250);
    h.check('a1', '首问已送达通道', h.delivered().indexOf('帮我看看今天的运势') >= 0,
      true, h.delivered().join(' | '));

    // 助手回复 → 开始播报
    h.server.reply(REPLY);
    h.check('a2', '回复进入播报（tts 正在播）', h.tts.isPlaying() === true, true, h.tts.isPlaying());
    h.audio.playCurrent();     // 第一段真正出声
    h.check('a3', '播报中状态 = speaking', h.lastState() === 'speaking', 'speaking', h.lastState());

    var stopsBefore = h.ttsStopCount();
    var deliveredBefore = h.delivered().length;

    // 播报期间用户开口一句
    h.feedAsr('barge_instruction');
    h.clock.tick(300);

    var deliveredNow = h.delivered();
    h.check('a4', '打断句被当作用户话送达通道',
      deliveredNow.indexOf(BARGED) >= 0, true, deliveredNow.join(' | '));
    h.check('a5', '播报被打断（tts 被显式停播）',
      h.ttsStopCount() > stopsBefore, '>' + stopsBefore, String(h.ttsStopCount()));

    // 打断后的新一轮走完 → 回到聆听
    h.finishPlayback();
    h.server.reply('好，不说了。');
    h.finishPlayback();
    h.clock.tick(700);
    h.check('a6', '打断后回到聆听（your_turn 且收音已恢复）',
      h.lastState() === 'your_turn' && h.asrPaused() === false,
      'your_turn & 收音恢复', h.lastState() + ' & 收音暂停=' + h.asrPaused());

    h.note('打断前已送达 ' + deliveredBefore + ' 条；打断后 ' + deliveredNow.length + ' 条');
    h.note('tts 显式停播次数：打断前 ' + stopsBefore + '，打断后 ' + h.ttsStopCount());
    return h.result({ id: 'a', title: this.title });
  }
};
