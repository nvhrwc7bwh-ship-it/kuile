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
const auth = require('./auth');
const service = require('./service');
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
 * GET /admin/api/audit/pending?bizType=&limit=&offset=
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
 */
api.post('/flags', async (req, res, next) => {
  try {
    res.json(ok(await service.createFlag(req.body || {}), '已建局'));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /admin/api/checkin
 * body: { accountNo, flagId, day, weight, assetId, note }
 */
api.post('/checkin', async (req, res, next) => {
  try {
    res.json(ok(await service.doCheckin(req.body || {}), '已打卡'));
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

/* ---------------------------------------------------------------------------
 * 三、挂载
 * ------------------------------------------------------------------------ */

router.use('/api', api);

module.exports = router;
