/* ============================================================
 * make-wav.js —— 生成本地音频夹具（.wav）与 manifest.json
 * ------------------------------------------------------------
 * harness 离线运行，没有真实 ASR 引擎，无法把 .wav 解码成文字；
 * 因此 .wav 是「真实存在的本地音频文件」，manifest 里的 transcript 是
 * 该音频在同声传译插件下的期望转写（由 harness 注入插件回调）。
 * 换真机时：用真实录音替换这些 .wav，并把真实转写写进 transcript 即可，
 * 用例代码不变——驱动口一直是「本地音频文件」。
 *
 * 运行： node tools/ft-probe/fixtures/make-wav.js
 * ============================================================ */
var fs = require('fs');
var path = require('path');

var DIR = __dirname;
var AUDIO = path.join(DIR, 'audio');

function wavSilence(seconds, sampleRate) {
  sampleRate = sampleRate || 16000;
  var samples = Math.round(seconds * sampleRate);
  var dataLen = samples * 2;             // 16-bit mono
  var buf = Buffer.alloc(44 + dataLen);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);             // fmt chunk size
  buf.writeUInt16LE(1, 20);              // PCM
  buf.writeUInt16LE(1, 22);              // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32);              // block align
  buf.writeUInt16LE(16, 34);             // bits per sample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataLen, 40);
  // data 区保持全 0（静音占位）；真实录音请替换本文件
  return buf;
}

var fixtures = [
  { id: 'user_question', file: 'audio/user-question.wav', seconds: 1.2, transcript: '帮我看看今天的运势' },
  { id: 'barge_instruction', file: 'audio/barge-instruction.wav', seconds: 0.9, transcript: '等一下先别说了' },
  { id: 'echo_of_tts', file: 'audio/echo-of-tts.wav', seconds: 1.4, transcript: '今晚早点儿休息明天会更好' },
  { id: 'user_new', file: 'audio/user-new.wav', seconds: 1.0, transcript: '帮我把明天的天气说一下' }
];

if (!fs.existsSync(AUDIO)) fs.mkdirSync(AUDIO, { recursive: true });

fixtures.forEach(function (f) {
  var abs = path.join(DIR, f.file);
  fs.writeFileSync(abs, wavSilence(f.seconds));
  console.log('wrote', path.relative(DIR, abs), fs.statSync(abs).size, 'bytes');
});

var manifest = {
  note: '本地音频夹具。harness 离线无 ASR 引擎，不解析音频内容：.wav 是真实存在的本地音频文件，'
      + 'transcript 为该音频在同声传译插件下的期望转写，由 harness 注入 onRecognize/onStop。',
  fixtures: fixtures.map(function (f) { return { id: f.id, file: f.file, transcript: f.transcript }; })
};

fs.writeFileSync(path.join(DIR, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log('wrote manifest.json');
