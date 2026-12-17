/**
 * 亏了 · 网页后台 · 路由
 * ===========================================================================
 * 【结构】
 *   /admin/login       登录（不需要鉴权）
 *   /admin/logout      登出
 *   /admin/*           其它全部需要鉴权
 *
 * 【鉴权方式】
 *   请求头 X-Admin-Token（不是 Cookie、不是 query 参数）
 *   —— 避免 token 出现在浏览器历史 / 服务器访问日志里。
 * ===========================================================================
 */
const path = require('path');
const express = require('express');
const multer = require('multer');
const auth = require('./auth');
const service = require('./service');
const witnessPanel = require('./witnessPanel');
const { ok, BizError, ERR } = require('../src/utils');

const router = express.Router();

/* ---------------------------------------------------------------------------
 * 一、登录 / 登出
 * ------------------------------------------------------------------------ */

const INDEX_HTML = path.join(__dirname, 'index.html');

/**
 * GET /admin/  —— 面板页面
 */
router.get('/', (req, res, next) => {
  res.sendFile(INDEX_HTML, (err) => {
    if (err) next(err);
  });
});

/**
 * POST /admin/login
 * body: { password }
 */
router.post('/login', (req, res) => {
  const { password } = req.body || {};
  const r = auth.login(password);
  if (!r.ok) {
    res.status(r.msg.indexOf('不可用') >= 0 ? 404 : 401)
      .json({ code: r.msg.indexOf('不可用') >= 0 ? ERR.NOT_FOUND : ERR.UNAUTHORIZED, msg: r.msg });
    return;
  }
  res.json(ok({ token: r.token }, '登录成功'));
});

/**
 * POST /admin/logout
 */
router.post('/logout', auth.requireAdmin, (req, res) => {
  auth.logout(req.adminToken);
  res.json(ok(null, '已退出'));
});

/* ---------------------------------------------------------------------------
 * 二、业务接口（全部要鉴权）
 * ------------------------------------------------------------------------ */

const api = express.Router();
api.use(auth.requireAdmin);

/* ---- 总览 ---- */
api.get('/stats', async (req, res, next) => {
  try {
    res.json(ok(await service.stats()));
  } catch (e) {
    next(e);
  }
});

/* ===========================================================================
 * 模块 1：人工审核
 * ========================================================================= */

/**
 * GET /admin/api/audit/pending?bizType=&reason=&sort=&limit=&offset=
 *
 * ⚠️ 2026-12-07 新增 reason（按审核原因筛）和 sort（排序）两个参数。
 */
api.get('/audit/pending', async (req, res, next) => {
  try {
    res.json(ok(await service.listPending(req.query || {})));
  } catch (e) {
    next(e);
  }
});

/**
 * GET /admin/api/audit/history?bizType=&bizId=&limit=&offset=
 */
api.get('/audit/history', async (req, res, next) => {
  try {
    res.json(ok(await service.listHistory(req.query || {})));
  } catch (e) {
    next(e);
  }
});

/**
 * GET /admin/api/tickets —— 客诉列表
 */
api.get('/tickets', async (req, res, next) => {
  try {
    res.json(ok(await service.listSupportTickets(req.query || {})));
  } catch (e) {
    next(e);
  }
});

/**
 * GET /admin/api/tickets/:id —— 客诉详情
 */
api.get('/tickets/:id', async (req, res, next) => {
  try {
    res.json(ok(await service.getSupportTicket(req.params.id)));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /admin/api/tickets/:id/handle —— 回复 / 结案
 * body: { action: 'reply'|'close', reply }
 */
api.post('/tickets/:id/handle', async (req, res, next) => {
  try {
    const body = req.body || {};
    const r = await service.handleSupportTicket(req.params.id, {
      action: body.action,
      reply: body.reply,
      handler: 'admin',
    });
    res.json(ok(r, body.action === 'close' ? '已结案' : '已回复'));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /admin/api/tickets/:id/refund —— 补退押金（不改节点）
 * body: { amount, note }
 */
api.post('/tickets/:id/refund', async (req, res, next) => {
  try {
    const body = req.body || {};
    const r = await service.refundSupportTicket(req.params.id, {
      amount: body.amount,
      note: body.note,
      handler: 'admin',
    });
    res.json(ok(r, '补退已发起'));
  } catch (e) {
    next(e);
  }
});

/**
 * GET /admin/api/audit/:id  —— 详情
 */
api.get('/audit/:id', async (req, res, next) => {
  try {
    res.json(ok(await service.getAuditDetail(req.params.id)));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /admin/api/audit/:id/review
 * body: { action: 'approve'|'reject', note }
 */
api.post('/audit/:id/review', async (req, res, next) => {
  try {
    const body = req.body || {};
    const r = await service.review({
      auditId: req.params.id,
      action: body.action,
      note: body.note,
      /* 事件审核「不通过」的性质：cheat 造假 / invalid 不合规 */
      nature: body.nature,
    });
    res.json(ok(r, r.status === 'approved' ? '已通过' : '已驳回'));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /admin/api/audit/resync
 * body: { limit }
 * 把「该审但漏入队」的记录补进待审队列
 */
api.post('/audit/resync', async (req, res, next) => {
  try {
    const r = await service.resyncPending(req.body || {});
    res.json(ok(r, '已补入 ' + (r.checkinAdded + r.objectionAdded) + ' 条待审'));
  } catch (e) {
    next(e);
  }
});

/* ===========================================================================
 * 模块 2：内测账号管理
 * ========================================================================= */

/**
 * GET /admin/api/accounts
 */
api.get('/accounts', async (req, res, next) => {
  try {
    res.json(ok(await service.listAccounts()));
  } catch (e) {
    next(e);
  }
});

/**
 * PATCH /admin/api/accounts/:id
 * body: { nickname, bio, creditScore }
 *
 * ⚠️ 改昵称/签名/信用分 —— 后台里可以就地编辑，不用进详情页。
 */
api.patch('/accounts/:id', async (req, res, next) => {
  try {
    res.json(ok(await service.updateAccount(req.params.id, req.body || {}), '已保存'));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /admin/api/accounts/diversify-avatars
 * 内测头像打散（人/景/动物/静物），覆盖原头像
 */
api.post('/accounts/diversify-avatars', async (req, res, next) => {
  try {
    const r = await service.diversifyTestAvatars();
    res.json(ok(r, '已更新 ' + r.ok + ' 个头像'));
  } catch (e) {
    next(e);
  }
});

/**
 * PUT /admin/api/accounts/:id/avatar
 * body: { avatarUrl }
 *
 * ⚠️ 直接传 URL —— 选图 → 上传 COS → 拿 URL → 直接设，
 *    不用绕素材库。
 */
api.put('/accounts/:id/avatar', async (req, res, next) => {
  try {
    const url = (req.body || {}).avatarUrl;
    res.json(ok(await service.setAccountAvatar(req.params.id, url), '头像已更新'));
  } catch (e) {
    next(e);
  }
});

/**
 * GET /admin/api/flags  —— 列出所有测试账号名下的局
 */
api.get('/flags', async (req, res, next) => {
  try {
    res.json(ok(await service.listTestFlags()));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /admin/api/accounts/init
 * body: { count, nicknameTpl, creditScore, flagsCreated, depositDefault, inPool, startNo }
 */
api.post('/accounts/init', async (req, res, next) => {
  try {
    const r = await service.initAccounts(req.body || {});
    res.json(ok(r, '已生成 ' + (r.created ? r.created.length : 0) + ' 个测试账号'));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /admin/api/flags
 * body: { accountNo, title, startWeight, targetWeight, periodDays, depositAmount, witnessAccountNos }
 *
 * ⚠️ 2026-12-07：建局后【默认留在筹备期】——
 *   跟真实用户一样（建局后有 24 小时筹备期）。
 *   管理员可以点「结束筹备期」提前转正。
 */
api.post('/flags', async (req, res, next) => {
  try {
    const body = Object.assign({}, req.body || {});
    /* 默认留在筹备期（除非显式要求立刻转正） */
    if (body.keepPrep === undefined) body.keepPrep = true;
    res.json(ok(await service.createFlag(body), '已建局'));
  } catch (e) {
    next(e);
  }
});

/**
 * GET /admin/api/flags/options?accountNo=01
 *
 * ⚠️ 2026-12-07 新增
 *   建局表单的可选项：押金档位（按规则算）+ 见证人候选。
 *   —— 前端不再让管理员手填金额、逗号分隔见证人编号。
 */
api.get('/flags/options', async (req, res, next) => {
  try {
    res.json(ok(await service.flagOptions(req.query.accountNo)));
  } catch (e) {
    next(e);
  }
});

/**
 * GET /admin/api/flags/by-account?accountNo=01
 * 某个测试号名下全部 Flag（含已取消）—— 立 FLAG 弹窗清理列表
 * ⚠️ 只认测试号
 */
api.get('/flags/by-account', async (req, res, next) => {
  try {
    res.json(ok(await service.listAccountFlags(req.query.accountNo)));
  } catch (e) {
    next(e);
  }
});

/**
 * GET /admin/api/deposits
 * 押金流水列表（对账）：scope / status / q / limit / offset
 */
api.get('/deposits', async (req, res, next) => {
  try {
    res.json(ok(await service.listDeposits(req.query || {})));
  } catch (e) {
    next(e);
  }
});

/**
 * GET /admin/api/pay-errors —— 支付异常日志
 */
api.get('/pay-errors', async (req, res, next) => {
  try {
    res.json(ok(await service.listPayErrors(req.query || {})));
  } catch (e) {
    next(e);
  }
});

/**
 * GET /admin/api/users/real
 * 正式用户明细（只读）
 */
api.get('/users/real', async (req, res, next) => {
  try {
    res.json(ok(await service.listRealUsers(req.query || {})));
  } catch (e) {
    next(e);
  }
});

/**
 * GET /admin/api/users/:id/overview
 * 正式用户详情（只读）
 */
api.get('/users/:id/overview', async (req, res, next) => {
  try {
    res.json(ok(await service.getRealUserOverview(req.params.id)));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /admin/api/users/:id/update
 * 小程序管理员特权：改昵称 / 简介 / 信用分
 * body: { nickname?, bio?, creditScore? }
 */
api.post('/users/:id/update', async (req, res, next) => {
  try {
    const r = await service.updateMpAdminUser(req.params.id, req.body || {});
    res.json(ok(r, '已更新'));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /admin/api/users/:id/reset
 * 小程序管理员特权：清空业务数据（保留头像昵称与管理员身份）
 */
api.post('/users/:id/reset', async (req, res, next) => {
  try {
    const r = await service.resetMpAdminUser(req.params.id);
    res.json(ok(r, '已清空该管理员业务数据'));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /admin/api/users/:id/force-logout
 * 小程序管理员特权：强制下线
 */
api.post('/users/:id/force-logout', async (req, res, next) => {
  try {
    const r = await service.forceLogoutMpAdminUser(req.params.id);
    res.json(ok(r, '已强制下线'));
  } catch (e) {
    next(e);
  }
});

/**
 * GET /admin/api/mp-admins —— 小程序管理员白名单
 */
api.get('/mp-admins', async (req, res, next) => {
  try {
    res.json(ok({ list: await service.listMpAdmins() }));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /admin/api/mp-admins —— 设为 / 取消小程序管理员
 * body: { userId, enabled, note? }
 */
api.post('/mp-admins', async (req, res, next) => {
  try {
    const body = req.body || {};
    const r = await service.setMpAdmin(body.userId, !!body.enabled, body.note);
    res.json(ok(r, r.enabled ? '已设为小程序管理员' : '已取消小程序管理员'));
  } catch (e) {
    next(e);
  }
});

/**
 * GET /admin/api/flags/:id/deposit
 * 单局押金详情：名义/实收/订单/流水
 */
api.get('/flags/:id/deposit', async (req, res, next) => {
  try {
    res.json(ok(await service.getFlagDeposit(req.params.id)));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /admin/api/flags/:id/end-prep
 *
 * ⚠️ 2026-12-07 新增
 *   把筹备中的局推进到「进行中」（冻结见证席名单）。
 */
api.post('/flags/:id/end-prep', async (req, res, next) => {
  try {
    res.json(ok(await service.endPrep(req.params.id), '筹备期已结束'));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /admin/api/flags/:id/hard-delete
 * 硬删一局（仅测试号发起的局；正式号一律拒绝）
 */
api.post('/flags/:id/hard-delete', async (req, res, next) => {
  try {
    res.json(ok(await service.hardDeleteTestFlag(req.params.id), '已删除'));
  } catch (e) {
    next(e);
  }
});

/**
 * 【临时 · 用完删】POST /admin/api/flags/:id/jump-last-day
 * body: { fillHistory? }
 */
api.post('/flags/:id/jump-last-day', async (req, res, next) => {
  try {
    res.json(ok(await service.jumpToLastDay(req.params.id, req.body || {}), '已快进到最后一天'));
  } catch (e) {
    next(e);
  }
});

/**
 * 【临时 · 用完删】POST /admin/api/flags/:id/force-settle
 */
api.post('/flags/:id/force-settle', async (req, res, next) => {
  try {
    res.json(ok(await service.forceSettle(req.params.id), '强制结算已执行'));
  } catch (e) {
    next(e);
  }
});

/**
 * 【临时 · 用完删】POST /admin/api/flags/:id/jump-last-and-settle
 */
api.post('/flags/:id/jump-last-and-settle', async (req, res, next) => {
  try {
    res.json(ok(await service.jumpLastAndSettle(req.params.id, req.body || {}), '一键结算预览完成'));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /admin/api/checkin
 * body: { accountNo, flagId, day, weight, photoUrl, note }
 */
api.post('/checkin', async (req, res, next) => {
  try {
    res.json(ok(await service.doCheckin(req.body || {}), '已打卡'));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /admin/api/checkin/by-url
 * body: { accountNo, flagId, day, photoUrl, photoUrls, weight, note }
 *
 * ⚠️ 直接传照片 URL —— 不经过素材库。
 *    打卡弹窗里选完图就调这个，省掉「先传素材、再选素材」两次转发。
 */
api.post('/checkin/by-url', async (req, res, next) => {
  try {
    res.json(ok(await service.doCheckinByUrl(req.body || {}), '已打卡'));
  } catch (e) {
    next(e);
  }
});

/**
 * GET /admin/api/accounts/:no/checkin/today
 *
 * ⚠️ 2026-12-07 新增
 *   账号列表里打过卡的账号，按钮从「打卡」变成「查看详情」，
 *   点它就调这个接口，拿到今天这条打卡记录（照片 / 体重 / 判定）。
 */
api.get('/accounts/:no/checkin/today', async (req, res, next) => {
  try {
    res.json(ok(await service.getTodayCheckin(req.params.no)));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /admin/api/witness/quick
 * body: { accountNo, flagId, nodeIndex, decision, reason }
 *
 * ⚠️ 2026-12-07 新增
 *   「见证」列里的「待见证」点一下 → 直接在这里投票。
 *   走既有 /api/witness/verdict，规则原样生效。
 */
api.post('/witness/quick', async (req, res, next) => {
  try {
    const r = await service.quickWitness(req.body || {});
    res.json(ok(r, r.toAudit ? '判定已提交，已转人工审核' : '判定已提交'));
  } catch (e) {
    next(e);
  }
});

/* ===========================================================================
 * 见证弹窗（内测账号页面「见证」列）
 * ---------------------------------------------------------------------------
 * ⚠️ 全部动作都带 accountNo，且只认测试账号 —— 后台不能对正式用户执行。
 *    详见 witnessPanel.js 顶部注释。
 * ======================================================================== */

/** GET /admin/api/witness/panel?accountNo=01 —— 弹窗的全部数据 */
api.get('/witness/panel', async (req, res, next) => {
  try {
    res.json(ok(await witnessPanel.getPanel(req.query.accountNo)));
  } catch (e) {
    next(e);
  }
});

/** GET /admin/api/witness/candidates?accountNo=&flagId=&q= —— 邀请候选（全部用户） */
api.get('/witness/candidates', async (req, res, next) => {
  try {
    res.json(ok(await witnessPanel.candidates(req.query || {})));
  } catch (e) {
    next(e);
  }
});

/** GET /admin/api/witness/recruiting?accountNo= —— 全部招募中的 FLAG（可申请成为见证席） */
api.get('/witness/recruiting', async (req, res, next) => {
  try {
    res.json(ok(await witnessPanel.listRecruiting(req.query.accountNo)));
  } catch (e) {
    next(e);
  }
});

/** POST /admin/api/witness/apply-recruit  body: { accountNo, flagId } —— 测试账号申请当见证席 */
api.post('/witness/apply-recruit', async (req, res, next) => {
  try {
    const r = await witnessPanel.applyRecruiting(req.body || {});
    res.json(ok(r, r.msg));
  } catch (e) {
    next(e);
  }
});

/** POST /admin/api/witness/recruit  body: { accountNo, flagId } */
api.post('/witness/recruit', async (req, res, next) => {
  try {
    const r = await witnessPanel.recruitOpen(req.body || {});
    res.json(ok(r, r.msg));
  } catch (e) {
    next(e);
  }
});

/** POST /admin/api/witness/invite  body: { accountNo, flagId, userIds } */
api.post('/witness/invite', async (req, res, next) => {
  try {
    const r = await witnessPanel.invite(req.body || {});
    res.json(ok(r, '已邀请 ' + r.invited + ' 人'));
  } catch (e) {
    next(e);
  }
});

/** POST /admin/api/witness/applicant  body: { accountNo, flagId, userId, action: accept|decline } */
api.post('/witness/applicant', async (req, res, next) => {
  try {
    const r = await witnessPanel.handleApplicant(req.body || {});
    res.json(ok(r, r.msg));
  } catch (e) {
    next(e);
  }
});

/** POST /admin/api/witness/respond  body: { accountNo, flagId, accept } —— 测试账号回应收到的邀请 */
api.post('/witness/respond', async (req, res, next) => {
  try {
    const r = await witnessPanel.respondInvite(req.body || {});
    res.json(ok(r, r.msg));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /admin/api/flags/batch
 * body: { fromNo, toNo, titleTpl, periodDays, startWeight, targetWeight,
 *         depositAmount, witnessCount, witnessMode, witnessAccountNos }
 *
 * 批量建局 —— 见证账号自动轮换分配
 */
api.post('/flags/batch', async (req, res, next) => {
  try {
    const r = await service.batchCreateFlags(req.body || {});
    res.json(ok(r, '批量建局完成：成功 ' + r.ok + ' 个，跳过 ' + r.skipped + ' 个，失败 ' + r.failed + ' 个'));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /admin/api/checkin/batch
 * body: { items: [{accountNo, flagId, day, photoUrl, photoUrls, weight, note}],
 *         autoWeight, weightStep }
 */
api.post('/checkin/batch', async (req, res, next) => {
  try {
    const r = await service.batchCheckin(req.body || {});
    res.json(ok(r, '批量打卡完成：成功 ' + r.ok + ' 个，失败 ' + r.failed + ' 个'));
  } catch (e) {
    next(e);
  }
});

/**
 * GET /admin/api/timeline
 *
 * 时间轴：账号 × 天，一眼看出谁掉队了
 */
api.get('/timeline', async (req, res, next) => {
  try {
    res.json(ok(await service.timeline(req.query || {})));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /admin/api/witness/setup
 * body: { accountNo, flagId, witnessAccountNos }
 */
api.post('/witness/setup', async (req, res, next) => {
  try {
    res.json(ok(await service.witnessSetup(req.body || {}), '见证席已就绪'));
  } catch (e) {
    next(e);
  }
});

/* ===========================================================================
 * 上传（到 COS）
 * ---------------------------------------------------------------------------
 * ⚠️ 2026-12-07【头像库整个删掉了】
 *   用户要求：「后台整体删除头像库相关展示与功能」。
 *
 *   原来的「素材库」同时管头像和打卡照，是个中间层：
 *     选图 → 传素材 → 再选素材 → 打卡
 *   —— 两次转发，正是用户抱怨「不要素材库，相当于二次转发」的那件事。
 *
 *   现在改成：
 *     · 头像 —— 账号列表里点头像 → 直接上传 → 直接设（?sub=avatar）
 *     · 打卡照 —— 打卡弹窗里点照片框 → 直接上传 → 直接打卡
 *   都没有中间表，所以素材库这层整个不需要了。
 *
 *   ⚠️ /upload/photo 【保留】—— 它是上面两条链路共用的「上传到 COS」能力，
 *      跟「素材库」不是一回事。
 * ========================================================================= */

/* multer：内存存储，不落磁盘 */
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: function (req, file, cb) {
    const okTypes = ['image/jpeg', 'image/png', 'image/webp'];
    if (okTypes.indexOf(file.mimetype) >= 0) {
      cb(null, true);
    } else {
      cb(new BizError(ERR.PARAM, '只支持 jpg / png / webp 格式的图片'));
    }
  },
});

/**
 * POST /admin/api/upload/photo  （multipart/form-data，字段名 file）
 *
 * ⚠️ 只上传到 COS、返回 URL —— 【不落 test_asset 表】。
 *   这是「打卡弹窗里直接选图」的关键：
 *   选图 → 立刻上传 → 拿到 URL → 直接打卡，
 *   中间没有「素材库」这一层，不需要二次转发。
 *
 *   query: sub  可选，COS 子目录（默认 photo）
 */
api.post('/upload/photo', upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) throw new BizError(ERR.PARAM, '没有收到文件');

    const ext = (req.file.originalname || 'x.jpg').split('.').pop();
    const sub = req.query.sub || 'photo';
    const url = await service.uploadToCos(req.file.buffer, ext, sub);

    res.json(ok({ url: url }, '已上传'));
  } catch (e) {
    if (e && e.code === 'LIMIT_FILE_SIZE') {
      res.status(400).json({ code: ERR.PARAM, msg: '图片不能超过 8MB', data: null });
      return;
    }
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 三、挂载
 * ------------------------------------------------------------------------ */

router.use('/api', api);

module.exports = router;
