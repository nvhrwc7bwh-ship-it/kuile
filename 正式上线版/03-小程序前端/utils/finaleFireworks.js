/**
 * 胜利烟花粒子（打卡完成页 / 目标详情成功态共用）
 * ---------------------------------------------------------------------------
 * 返回若干簇 burst：{ i, x%, y%, delay, dots[] }
 * 页面用 CSS .fw-* 播完后自行关掉 overlay。
 */
function buildFinaleBursts(opt) {
  opt = opt || {};
  const wave2 = opt.short ? false : true;
  const colors = [
    '#FF6B00', '#FF8A3D', '#FFB347', '#FFD4A8', '#FF9F1A',
    '#FFE08A', '#FF5A5A', '#3F7A58', '#7BC47F', '#FFC078',
  ];
  const centers = wave2
    ? [
      { x: 50, y: 22, delay: 0 },
      { x: 18, y: 34, delay: 320 },
      { x: 82, y: 30, delay: 560 },
      { x: 36, y: 18, delay: 1400 },
      { x: 64, y: 26, delay: 1680 },
      { x: 50, y: 40, delay: 2100 },
    ]
    : [
      { x: 50, y: 24, delay: 0 },
      { x: 20, y: 36, delay: 380 },
      { x: 80, y: 32, delay: 720 },
      { x: 50, y: 42, delay: 1200 },
    ];
  const n = wave2 ? 22 : 18;
  return centers.map(function (c, bi) {
    const dots = [];
    for (let i = 0; i < n; i++) {
      let cls = '';
      if (i % 5 === 0) cls = 'big';
      else if (i % 3 === 0) cls = 'spark';
      else if (i % 4 === 0) cls = 'tiny';
      dots.push({
        i: i,
        a: Math.round((360 / n) * i + (i % 2 === 0 ? -8 : 10)),
        c: colors[(bi * 3 + i) % colors.length],
        cls: cls,
      });
    }
    return { i: bi, x: c.x, y: c.y, delay: c.delay, dots: dots };
  });
}

/** short 模式约 3.6s；完整两波约 5.2s */
function finaleDurationMs(opt) {
  return (opt && opt.short) ? 3600 : 5200;
}

module.exports = { buildFinaleBursts, finaleDurationMs };
