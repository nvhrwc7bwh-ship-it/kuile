/**
 * 亏了 · 见证席招募 · 统一收口
 * ===========================================================================
 * 【产品口径 · 2026-12-07】
 *   ① 只有【筹备期】可以招募 / 报名 / 接受报名。
 *   ② 不再有固定的「24 小时招募窗口」—— 招募什么时候结束，只看这一局还在不在筹备期。
 *   ③ 一旦这一局离开筹备期（筹备结束开始跑 / 手动结束筹备 / 发起人取消），
 *      招募立刻关闭；没处理完的报名自动作废，并通知报名人「招募已结束」。
 *
 * 【为什么要一个公共函数】
 *   筹备期结束有 4 个入口：
 *     · flagService.syncLifecycles   定时任务到点自动结束
 *     · devtool.skipPrep             开发面板 / 网页后台「结束筹备期」
 *     · admin.skipPrep               管理接口「跳过筹备期」
 *     · flagService.cancelFlag       发起人取消
 *   四处各写一遍很容易漏一处 —— 漏了就会留着一条「招募中」的幽灵招募，
 *   广场「招募中」里还能看到一个已经开始的局。统一走这个函数。
 *
 * 【报名的「作废」怎么表示】
 *   recruit_applicant.status 的枚举只有 applied / accepted / declined，
 *   不新增枚举值（避免迁移）。招募行置为 closed 后：
 *     · 所有读取报名名单的地方都只看 status='open' 的招募 → 作废的报名自然不再出现；
 *     · 报名人收到一条「招募已结束」通知。
 * ===========================================================================
 */
const { newId } = require('../utils');

/** 报名人收到的通知类型（通知图标走 default） */
const NOTIFY_TYPE = 'recruit_closed';

/**
 * 关闭某一局的所有进行中招募，并通知还没被处理的报名人
 *
 * @param {object} exec   db 或事务对象（需要 query / execute）
 * @param {string} flagId
 * @param {string} [title] 局标题（通知里用；不传就不带标题）
 * @returns {Promise<{closed:number, notified:number}>}
 */
async function closeRecruitOfFlag(exec, flagId, title) {
  const opens = await exec.query(
    `SELECT id, publisher_id FROM recruit WHERE flag_id = ? AND status = 'open'`,
    [flagId]
  );
  let notified = 0;
  for (const r of opens || []) {
    const pending = await exec.query(
      `SELECT user_id FROM recruit_applicant WHERE recruit_id = ? AND status = 'applied'`,
      [r.id]
    );
    await exec.execute(`UPDATE recruit SET status = 'closed' WHERE id = ?`, [r.id]);
    for (const a of pending || []) {
      if (a.user_id === r.publisher_id) continue;
      await exec.execute(
        `INSERT INTO notification (id, user_id, type, title, content, flag_id)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          newId('ntf'), a.user_id, NOTIFY_TYPE,
          '招募已结束',
          (title ? '「' + String(title).slice(0, 30) + '」' : '你报名的这一局')
            + '的见证席招募已结束，你的报名没有被通过。',
          flagId,
        ]
      );
      notified++;
    }
  }
  return { closed: (opens || []).length, notified: notified };
}

module.exports = { closeRecruitOfFlag, NOTIFY_TYPE };
