#!/usr/bin/env node
/* ============================================================
 * run.js —— ft-probe 入口
 * ------------------------------------------------------------
 *   node tools/ft-probe/run.js                 # 跑三个场景，出对照报告
 *   node tools/ft-probe/run.js --scenario a    # 只跑一个（内部/调试用）
 *   node tools/ft-probe/run.js --verbose       # 附带被测代码的 console 日志
 *   node tools/ft-probe/run.js --json          # 机器可读（每场景一行）
 *   node tools/ft-probe/run.js --allow-fail    # 有失败也返回 0（基线对照用）
 *
 * 每个场景在独立子进程里跑：被测模块 (tts/asr) 是模块级单例，
 * 独立进程才能保证场景之间零串扰（时钟、队列、录音实例全部重置）。
 * ============================================================ */
var path = require('path');
var cp = require('child_process');

var SCENARIOS = require('./scenarios/index.js');

function parseArgs(argv) {
  var o = { scenario: '', verbose: false, json: false, allowFail: false };
  for (var i = 0; i < argv.length; i++) {
    var a = argv[i];
    if (a === '--scenario') o.scenario = argv[++i];
    else if (a === '--verbose') o.verbose = true;
    else if (a === '--json') o.json = true;
    else if (a === '--allow-fail') o.allowFail = true;
  }
  return o;
}

function runOne(id, verbose) {
  var boot = require('./lib/boot.js').boot;
  var createHarness = require('./lib/harness.js').createHarness;
  var scenario = SCENARIOS.filter(function (s) { return s.id === id; })[0];
  if (!scenario) throw new Error('unknown scenario ' + id);

  var env = boot({});
  var h = createHarness(env);
  var result;
  try {
    h.boot();
    result = scenario.run(h);
  } finally {
    try { h.ft.stop(); } catch (e) { /* 忽略 */ }
    env.restoreConsole();
  }
  result.logs = verbose ? env.logs : null;
  return result;
}

/** 子进程模式：把结果作为一行 JSON 写到 stdout */
function childMain(o) {
  var result = runOne(o.scenario, o.verbose);
  process.stdout.write('\n__FT_PROBE__' + JSON.stringify(result) + '\n');
  process.exit(0);
}

function spawnOne(id, verbose) {
  var args = [__filename, '--scenario', id];
  if (verbose) args.push('--verbose');
  var r = cp.spawnSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  var out = (r.stdout || '') + '';
  var marker = out.lastIndexOf('__FT_PROBE__');
  if (marker < 0) {
    throw new Error('场景 ' + id + ' 子进程未返回结果\n--- stdout ---\n' + out + '\n--- stderr ---\n' + (r.stderr || ''));
  }
  var line = out.slice(marker + '__FT_PROBE__'.length).split('\n')[0];
  return JSON.parse(line);
}

function printResult(res, verbose) {
  console.log('\n场景 ' + res.id + '. ' + res.title + '  →  '
    + res.summary.passed + '/' + res.summary.total + ' 通过');
  res.assertions.forEach(function (a) {
    var tag = a.pass ? 'PASS' : 'FAIL';
    console.log('  [' + tag + '] ' + a.id + ' ' + a.desc
      + (a.pass ? '' : ('\n         期望 = ' + a.expected + '\n         实际 = ' + a.actual)));
  });
  (res.notes || []).forEach(function (n) { console.log('  · ' + n); });
  console.log('  状态轨迹: ' + (res.timeline || []).join('  →  '));
  if (verbose && res.logs) {
    console.log('  --- 被测代码日志（' + res.logs.length + ' 行，末 60 行）---');
    res.logs.slice(-60).forEach(function (l) { console.log('    [' + l.level + '] ' + l.text); });
  }
}

function main() {
  var o = parseArgs(process.argv.slice(2));

  if (o.scenario) return childMain(o);

  var results = SCENARIOS.map(function (s) { return spawnOne(s.id, o.verbose); });

  if (o.json) {
    results.forEach(function (r) { console.log(JSON.stringify(r)); });
  } else {
    console.log('============================================================');
    console.log('wanji-mp 自由对话「播报中可被打断」——协议级 harness（ft-probe）');
    console.log('被测：uniApp/utils/{free-talk,asr,tts}.js');
    console.log('打桩：wx / WechatSI 插件 / innerAudioContext / agent-ws 通道');
    console.log('说明：断言只到协议层（是否停播、用户话是否送达、状态是否回到聆听）');
    console.log('============================================================');
    results.forEach(function (r) { printResult(r, o.verbose); });
    var total = results.reduce(function (n, r) { return n + r.summary.total; }, 0);
    var passed = results.reduce(function (n, r) { return n + r.summary.passed; }, 0);
    console.log('\n------------------------------------------------------------');
    console.log('合计: ' + passed + '/' + total + ' 通过'
      + (passed === total ? '（全部通过）' : '（' + (total - passed) + ' 条未通过）'));
    console.log('------------------------------------------------------------');
  }

  var anyFail = results.some(function (r) { return r.summary.failed > 0; });
  process.exit(anyFail && !o.allowFail ? 1 : 0);
}

main();
