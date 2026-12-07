/**
 * 社交增强 · 纯函数单测（不连库）
 */
const assert = require('assert');
const B = require('../src/services/socialBoost');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('  ✓ ' + name);
  } catch (e) {
    failed += 1;
    console.log('  ✗ ' + name + '\n      ' + e.message);
  }
}

console.log('\n社交增强 socialBoost\n');

test('筹备期点赞总额在 3~12', function () {
  for (let i = 0; i < 80; i++) {
    const n = B.sampleLikeTotal('prep');
    assert.ok(n >= 3 && n <= 12, 'got ' + n);
  }
});

test('进行中点赞总额在 10~50', function () {
  for (let i = 0; i < 120; i++) {
    const n = B.sampleLikeTotal('running');
    assert.ok(n >= 10 && n <= 50, 'got ' + n);
  }
});

test('监督人数：筹备 0|1，进行中 1|2', function () {
  const prep = {};
  const run = {};
  for (let i = 0; i < 100; i++) {
    prep[B.sampleWatchTotal('prep')] = 1;
    run[B.sampleWatchTotal('running')] = 1;
  }
  assert.ok(prep[0] || prep[1]);
  assert.ok(!prep[2]);
  assert.ok(run[1] || run[2]);
  assert.ok(!run[0]);
});

test('拆单之和等于总额，且每笔 1~3', function () {
  [0, 1, 7, 12, 28, 50].forEach(function (t) {
    const parts = B.splitLikeDeltas(t);
    const sum = parts.reduce(function (a, b) { return a + b; }, 0);
    assert.strictEqual(sum, t);
    parts.forEach(function (p) {
      assert.ok(p >= 1 && p <= 3, 'part ' + p);
    });
  });
});

test('排槽数量正确且大致递增', function () {
  const slots = B.scheduleMinuteSlots(10, 8 * 60, 23 * 60, 20);
  assert.strictEqual(slots.length, 10);
  for (let i = 1; i < slots.length; i++) {
    assert.ok(slots[i] >= slots[i - 1], 'not sorted');
  }
});

test('chinaDateStr / chinaLocalToDate 可往返', function () {
  const d = B.chinaLocalToDate('2026-12-08', 10, 30);
  /* 北京 10:30 = UTC 02:30 */
  assert.strictEqual(d.toISOString(), '2026-12-08T02:30:00.000Z');
  assert.strictEqual(B.toMysqlUtc(d), '2026-12-08 02:30:00');
});

console.log('\n结果：' + passed + ' 通过，' + failed + ' 失败\n');
process.exit(failed ? 1 : 0);
