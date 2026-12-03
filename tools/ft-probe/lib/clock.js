/* ============================================================
 * clock.js —— 虚拟时钟
 * ------------------------------------------------------------
 * free-talk / asr / tts 全是定时器驱动的状态机（尾窗 400ms、状态保持 500ms、
 * 播报暂停守卫 15s、录音停滞窗口 3~10s …）。用真实时间跑用例既慢又不稳。
 * 这里接管 setTimeout / setInterval / Date.now，让用例用 clock.tick(ms) 精确推进，
 * 定时器按「到期时刻 → 序号」稳定排序触发。
 * 基准时间取真实 epoch 量级（非 0），避免代码里 `x || Date.now()` 把 0 当假值。
 * ============================================================ */
var BASE_NOW = 1700000000000;

function createClock() {
  var now = BASE_NOW;
  var seq = 0;
  var timers = new Map(); // id -> { id, at, fn, args, repeat, order }

  function schedule(fn, ms, repeat, args) {
    var id = ++seq;
    var delay = Math.max(0, (ms | 0));
    timers.set(id, {
      id: id,
      at: now + delay,
      fn: fn,
      args: args || [],
      repeat: repeat ? Math.max(1, delay) : 0,
      order: id
    });
    return id;
  }

  return {
    now: function () { return now; },
    setTimeout: function (fn, ms) { return schedule(fn, ms, false, Array.prototype.slice.call(arguments, 2)); },
    setInterval: function (fn, ms) { return schedule(fn, ms, true, Array.prototype.slice.call(arguments, 2)); },
    clear: function (id) { if (id) timers.delete(id); },
    pending: function () { return timers.size; },
    /** 推进 ms；期间按到期顺序执行所有定时器（含新排入的） */
    tick: function (ms) {
      var target = now + Math.max(0, (ms | 0));
      var guard = 0;
      for (;;) {
        var next = null;
        timers.forEach(function (t) {
          if (t.at > target) return;
          if (!next || t.at < next.at || (t.at === next.at && t.order < next.order)) next = t;
        });
        if (!next) break;
        now = Math.max(now, next.at);
        if (next.repeat) next.at = now + next.repeat; else timers.delete(next.id);
        try {
          next.fn.apply(null, next.args);
        } catch (e) {
          // 定时器回调异常不能静默吞掉：写进一个可读的旁路，由 boot 收集
          if (typeof createClock.onTimerError === 'function') createClock.onTimerError(e, next);
        }
        if (++guard > 200000) throw new Error('clock.tick guard tripped (interval with 0ms?)');
      }
      now = target;
    }
  };
}

module.exports = { createClock: createClock, BASE_NOW: BASE_NOW };
