'use strict';
/**
 * 亏了 · 正式上线版 · 真实库见证条体检（只读排查脚本）
 * ---------------------------------------------------------------------------
 * 【这个脚本做什么】
 *   连【真实开发库】，把每个局的打卡情况 + 算出来的见证条打出来 ——
 *   用来肉眼确认「打卡前不显示、打了就显示」这个规则生效了。
 *
 * ⚠️【只读】全程只 SELECT，绝不写库。
 *
 * 【怎么跑】
 *   node tools/check-witness-bar-live.js
 * ===========================================================================
 */
const db = require('../src/db');
const R = require('../src/domain/rules');
const { addDays } = require('../src/utils');

async function main() {
  console.log('══════ 真实库 · 见证条体检 ══════\n');

  const flags = await db.query(
    `SELECT f.id, f.user_id, f.title, f.period_days, f.start_date, f.end_date,
            f.status, u.nickname
       FROM flag f JOIN user u ON u.id = f.user_id
      ORDER BY f.created_at DESC
      LIMIT 30`
  );

  console.log(`找到 ${flags.length} 个局\n`);

  const verdicts = flags.length
    ? await db.query(
        `SELECT flag_id, node_index, decision FROM verdict
          WHERE flag_id IN (${flags.map(() => '?').join(',')})`,
        flags.map(f => f.id)
      )
    : [];

  const verdictsByFlag = new Map();
  verdicts.forEach(function (v) {
    if (!verdictsByFlag.has(v.flag_id)) verdictsByFlag.set(v.flag_id, []);
    verdictsByFlag.get(v.flag_id).push(v);
  });

  const checkins = flags.length
    ? await db.query(
        `SELECT flag_id, day_index, status FROM checkin
          WHERE flag_id IN (${flags.map(() => '?').join(',')})`,
        flags.map(f => f.id)
      )
    : [];

  /* flag_id → Map(day_index → status) */
  const checkinByFlag = new Map();
  checkins.forEach(function (c) {
    if (!checkinByFlag.has(c.flag_id)) checkinByFlag.set(c.flag_id, new Map());
    checkinByFlag.get(c.flag_id).set(Number(c.day_index), c.status);
  });

  /* flag_id → 应判人数（已接受、且不是发起人自己）
   * ⚠️ 2026-12-05：跟 flags.js / flagService.getFlag 统一口径 ——
   *   应判人数 = 已接受邀请的见证席人数，不是「周期有几个判定节点」。 */
  const witnesses = flags.length
    ? await db.query(
        `SELECT flag_id, user_id FROM flag_witness
          WHERE flag_id IN (${flags.map(() => '?').join(',')})
            AND status = 'accepted'`,
        flags.map(f => f.id)
      )
    : [];

  const shouldJudgeByFlag = new Map();
  const ownerByFlag = new Map(flags.map(f => [f.id, f.user_id]));
  witnesses.forEach(function (w) {
    if (ownerByFlag.get(w.flag_id) === w.user_id) return;
    shouldJudgeByFlag.set(w.flag_id, (shouldJudgeByFlag.get(w.flag_id) || 0) + 1);
  });

  const now = new Date();

  flags.forEach(function (f) {
    const dayNow = R.dayIndexOf(f.period_days, f.start_date, now);
    const period = R.PERIODS[f.period_days];
    const myCheckins = checkinByFlag.get(f.id) || new Map();

    /* —— 复刻 flags.js 的逻辑 —— */
    let picked = null;
    let reason = '';
    if (period && dayNow > 0 && dayNow <= period.totalDays) {
      const passedIdx = [];
      period.nodeDays.forEach(function (day, i) { if (day <= dayNow) passedIdx.push(i); });

      if (passedIdx.length > 0) {
        const idx = passedIdx[passedIdx.length - 1];
        const nodeDay = period.nodeDays[idx];
        const nodeDate = addDays(f.start_date, nodeDay - 1);
        const nv = (verdictsByFlag.get(f.id) || []).filter(v => Number(v.node_index) === idx + 1);
        const agg = R.aggregateVerdict(nv);
        const windowOpen = !R.isJudgeWindowClosed(nodeDate);
        const ckStatus = myCheckins.get(nodeDay);
        const nodeChecked = ckStatus === 'ok' || ckStatus === 'pending';

        if (nodeChecked && (windowOpen || agg.outcome === 'cheat' || agg.outcome === 'doubt')) {
          picked = {
            nodeIndex: idx + 1,
            nodeName: R.nodeNames(f.period_days)[idx],
            nodeDate,
            deadlineAt: R.judgeDeadlineMs(nodeDate),
            closed: R.isJudgeWindowClosed(nodeDate),
            outcome: agg.outcome,
            judged: agg.total,
            shouldJudge: shouldJudgeByFlag.get(f.id) || 0,
          };
        } else if (!nodeChecked) {
          reason = `最近节点 = 第 ${nodeDay} 天，打卡状态 = ${ckStatus || '还没打卡'} → 没有物证，不显示`;
        } else {
          reason = `最近节点 = 第 ${nodeDay} 天，结论是 pass 或没人判 → 收起`;
        }
      }
    } else if (period && dayNow > period.totalDays) {
      reason = '局已经结束';
    }

    /* —— 老的逻辑（只认今天 + 不看打卡）—— */
    const oldNodeIdx = period ? period.nodeDays.indexOf(dayNow) : -1;

    console.log('────────────────────────────────────────');
    console.log(`${f.nickname} · ${f.title}`);
    console.log(`  周期 ${f.period_days} 天 · 状态 ${f.status} · 今天第 ${dayNow} 天`);

    const ckText = [...myCheckins.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([d, s]) => `第${d}天:${s}`)
      .join(' ') || '（还没打过卡）';
    console.log(`  打卡：${ckText}`);

    console.log(`  老逻辑（只认今天）：${oldNodeIdx >= 0 ? '会显示' : '不显示'}`);
    console.log(`  新逻辑：${picked ? '显示' : '不显示'}`);
    if (picked) {
      const left = picked.deadlineAt - Date.now();
      const leftText = left > 0 ? `还剩 ${Math.floor(left / 3600000)} 小时` : '窗口已关';
      console.log(`    → ${picked.nodeName}（第 ${picked.nodeIndex} 节点，${picked.nodeDate}）`);
      console.log(`    → 判定 ${picked.judged}/${picked.shouldJudge} · 结论 ${picked.outcome} · ${leftText}`);
    } else if (reason) {
      console.log(`    （原因：${reason}）`);
    }
  });

  console.log('\n════════════════════════════════════════');
  console.log('（只读体检，没有改任何数据）');

  process.exit(0);
}

main().catch(function (e) {
  console.error('查库失败：', e.message);
  process.exit(1);
});
