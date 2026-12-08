/**
 * 亏了 · 开发工具面板 · HTTP 路由
 * ===========================================================================
 * 【这个文件是什么】
 *   面板的后端接口。挂载点：/devtool
 *   → 打开 http://127.0.0.1:3000/devtool/ 就是那个网页面板。
 *
 * 【接口一览】
 *   POST   /devtool/login              密码登录
 *   POST   /devtool/logout             注销
 *   GET    /devtool/api/stats           总览统计
 *   GET    /devtool/api/accounts        账号列表
 *   POST   /devtool/api/accounts/init   批量生成账号
 *   PATCH  /devtool/api/accounts/:id    改账号资料
 *   DELETE /devtool/api/accounts/:id    删账号
 *   POST   /devtool/api/accounts/:id/avatar  换头像
 *   GET    /devtool/api/assets           素材列表
 *   POST   /devtool/api/assets           上传素材
 *   DELETE /devtool/api/assets/:id       删素材
 *   GET    /devtool/api/flags            测试账号的局
 *   POST   /devtool/api/flags            建局
 *   POST   /devtool/api/checkin          打卡（过 AI 判定）
 *   POST   /devtool/api/checkin/force    强制通过
 *   POST   /devtool/api/witness/invite   邀请见证席
 *   POST   /devtool/api/witness/respond  接受邀请
 *   POST   /devtool/api/witness/verdict  提交判定
 *   GET    /devtool/api/witness/:flagId  见证席现状
 *   GET    /devtool/api/purge/preview    清理预览（只读）
 *   POST   /devtool/api/purge            一键清理
 *
 * 【⚠️ 与业务接口的隔离】
 *   · 面板接口全部在 /devtool 前缀下，跟 /api/* 完全分开
 *   · 面板用【自己的密码鉴权】，不碰小程序的 token 鉴权
 *   · 面板【从不】被业务代码调用；业务代码也【从不】调用面板
 *   → 删掉整个 devtool/ 文件夹 + server.js 里那一行，业务代码一行都不用动
 *
 * 【上线前清理】
 *   1. 删掉 devtool/ 文件夹
 *   2. 删掉 src/server.js 里挂载 devtool 的那一行
 *   3. （可选）跑 scripts/cleanup-devtool-users.sql 清掉表和列
 * ===========================================================================
 */
const path = require('path');
const express = require('express');
const multer = require('multer');
const auth = require('./auth');
const service = require('./service');
const { ok, BizError, ERR } = require('../src/utils');

const router = express.Router();

/* ---------------------------------------------------------------------------
 * 一、静态页面
 * ------------------------------------------------------------------------ */

/**
 * 面板网页（单文件 HTML，内联 CSS/JS）
 *
 * ⚠️ 只开放 index.html 这一个文件 ——
 *    auth.js / service.js / routes.js 是服务端源码，
 *    绝不能通过 HTTP 泄露出去（暴露了等于把鉴权逻辑送人）。
 *    所以这里不用 express.static（它会把整个目录都暴露），
 *    而是【精确地】只回 index.html，其他路径一律 404。
 */
const INDEX_HTML = path.join(__dirname, 'index.html');

router.get('/', (req, res, next) => {
  res.sendFile(INDEX_HTML, (err) => {
    if (err) next(err);
  });
});

/* ---------------------------------------------------------------------------
 * 二、登录
 * ------------------------------------------------------------------------ */

/**
 * POST /devtool/login
 * body: { password }
 */
router.post('/login', async (req, res, next) => {
  try {
    const { password } = req.body || {};
    const r = auth.login(password);
    if (!r.ok) {
      res.status(401).json({ code: ERR.UNAUTHORIZED, msg: r.msg, data: null });
      return;
    }
    res.json(ok({ token: r.token, ttl: auth.SESSION_TTL }, '登录成功'));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /devtool/logout
 */
router.post('/logout', auth.requireDevtool, (req, res) => {
  auth.logout(req.devtoolToken);
  res.json(ok(null, '已退出'));
});

/* ---------------------------------------------------------------------------
 * 三、面板业务接口（全部要鉴权）
 * ------------------------------------------------------------------------ */

const api = express.Router();
api.use(auth.requireDevtool);

/* ---- 总览 ---- */
api.get('/stats', async (req, res, next) => {
  try {
    res.json(ok(await service.stats()));
  } catch (e) {
    next(e);
  }
});

/* ---- 账号 ---- */
api.get('/accounts', async (req, res, next) => {
  try {
    res.json(ok(await service.listAccounts()));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /accounts/init
 * body: { count, nicknameTpl, creditScore, flagsCreated, depositDefault, inPool, startNo }
 */
api.post('/accounts/init', async (req, res, next) => {
  try {
    const r = await service.initAccounts(req.body || {});
    res.json(ok(r, '已生成 ' + r.created.length + ' 个测试账号'));
  } catch (e) {
    next(e);
  }
});

/**
 * PATCH /accounts/:id
 */
api.patch('/accounts/:id', async (req, res, next) => {
  try {
    res.json(ok(await service.updateAccount(req.params.id, req.body || {})));
  } catch (e) {
    next(e);
  }
});

/**
 * DELETE /accounts/:id
 */
api.delete('/accounts/:id', async (req, res, next) => {
  try {
    res.json(ok(await service.deleteAccount(req.params.id), '已删除'));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /accounts/:id/avatar
 * body: { assetId }
 */
api.post('/accounts/:id/avatar', async (req, res, next) => {
  try {
    const { assetId } = req.body || {};
    if (!assetId) throw new BizError(ERR.PARAM, '请选择一张头像素材');
    res.json(ok(await service.setAccountAvatar(req.params.id, assetId), '头像已更新'));
  } catch (e) {
    next(e);
  }
});

/* ---- 素材 ---- */
api.get('/assets', async (req, res, next) => {
  try {
    res.json(ok(await service.listAssets(req.query.kind)));
  } catch (e) {
    next(e);
  }
});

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
 * POST /assets  （multipart/form-data，字段名 file）
 * 其余字段放 query：kind / note / weight / handwrite
 */
api.post('/assets', upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) throw new BizError(ERR.PARAM, '没有收到文件');

    const ext = (req.file.originalname || 'x.jpg').split('.').pop();
    const kind = req.query.kind || 'photo';
    const url = await service.uploadToCos(req.file.buffer, ext, kind === 'avatar' ? 'avatar' : 'photo');

    const r = await service.addAsset({
      kind: kind,
      photoUrl: url,
      note: req.query.note || '',
      weight: req.query.weight,
      handwrite: req.query.handwrite || '',
    });

    res.json(ok({ id: r.id, url: url }, '素材已保存'));
  } catch (e) {
    if (e && e.code === 'LIMIT_FILE_SIZE') {
      res.status(400).json({ code: ERR.PARAM, msg: '图片不能超过 8MB', data: null });
      return;
    }
    next(e);
  }
});

/**
 * DELETE /assets/:id
 */
api.delete('/assets/:id', async (req, res, next) => {
  try {
    res.json(ok(await service.deleteAsset(req.params.id), '已删除'));
  } catch (e) {
    next(e);
  }
});

/* ---- Flag ---- */
api.get('/flags', async (req, res, next) => {
  try {
    res.json(ok(await service.listTestFlags()));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /flags
 * body: { accountNo, title, reason, startWeight, targetWeight, periodDays,
 *         depositAmount, backdateDays, fillHistory, assetIds,
 *         witnessAccountNos, keepPrep }
 */
api.post('/flags', async (req, res, next) => {
  try {
    res.json(ok(await service.createTestFlag(req.body || {}), '局已创建'));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /flags/:id/end-prep
 *   把筹备中的局推进到「进行中」（冻结见证席名单）
 */
api.post('/flags/:id/end-prep', async (req, res, next) => {
  try {
    res.json(ok(await service.endPrep(req.params.id), '筹备期已结束'));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /flags/:id/jump-last-day
 *   【临时测试】把这一局快进到「今天 = 最后一天」
 *   body: { fillHistory?, assetIds? }
 */
api.post('/flags/:id/jump-last-day', async (req, res, next) => {
  try {
    res.json(ok(await service.jumpToLastDay(req.params.id, req.body || {}), '已快进到最后一天'));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /flags/:id/force-settle
 *   【临时测试】绕过结算窗口，直接 settleFlag
 */
api.post('/flags/:id/force-settle', async (req, res, next) => {
  try {
    res.json(ok(await service.forceSettle(req.params.id), '强制结算已执行'));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /flags/:id/jump-last-and-settle
 *   【临时测试】快进末日 + 补齐历史 + 末日记通过 + 强制结算
 *   body: { fillHistory?, assetIds?, failWeight? }
 */
api.post('/flags/:id/jump-last-and-settle', async (req, res, next) => {
  try {
    res.json(ok(await service.jumpLastAndSettle(req.params.id, req.body || {}), '一键结算预览完成'));
  } catch (e) {
    next(e);
  }
});

/* ---- 打卡 ---- */
/**
 * POST /checkin
 * body: { accountNo, flagId, day, assetId, weight, note }
 */
api.post('/checkin', async (req, res, next) => {
  try {
    res.json(ok(await service.doCheckin(req.body || {}), '打卡已提交'));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /checkin/force
 * body: { checkinId }
 */
api.post('/checkin/force', async (req, res, next) => {
  try {
    res.json(ok(await service.forcePass(req.body || {}), '已强制通过'));
  } catch (e) {
    next(e);
  }
});

/* ---- 见证席 ---- */
/**
 * POST /witness/invite
 * body: { accountNo, flagId, witnessAccountNos }
 */
api.post('/witness/invite', async (req, res, next) => {
  try {
    res.json(ok(await service.witnessInvite(req.body || {}), '邀请已发出'));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /witness/setup
 *   一键编排：邀请 → 见证人全部接受 → 结束筹备期（冻结名单）
 * body: { accountNo, flagId, witnessAccountNos, endPrep }
 */
api.post('/witness/setup', async (req, res, next) => {
  try {
    res.json(ok(await service.witnessSetup(req.body || {}), '见证席已就位'));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /witness/respond
 * body: { accountNo, flagId, accept }
 */
api.post('/witness/respond', async (req, res, next) => {
  try {
    res.json(ok(await service.witnessRespond(req.body || {}), '已处理'));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /witness/verdict
 * body: { accountNo, flagId, nodeIndex, decision, reason }
 */
api.post('/witness/verdict', async (req, res, next) => {
  try {
    res.json(ok(await service.witnessVerdict(req.body || {}), '判定已提交'));
  } catch (e) {
    next(e);
  }
});

/**
 * GET /witness/:flagId
 */
api.get('/witness/:flagId', async (req, res, next) => {
  try {
    res.json(ok(await service.listWitnesses(req.params.flagId)));
  } catch (e) {
    next(e);
  }
});

/* ---- 清理 ---- */
/**
 * GET /purge/preview —— 只读，看将被删多少行
 */
api.get('/purge/preview', async (req, res, next) => {
  try {
    res.json(ok(await service.purgePreview()));
  } catch (e) {
    next(e);
  }
});

/**
 * POST /purge
 * body: { dropTables: 是否连 test_account / test_asset 表一起删 }
 */
api.post('/purge', async (req, res, next) => {
  try {
    const r = await service.purge(req.body || {});
    res.json(ok(r, '测试数据已清空'));
  } catch (e) {
    next(e);
  }
});

/* ---- 挂上业务接口 ---- */
router.use('/api', api);

/* ---------------------------------------------------------------------------
 * 四、面板自己的错误处理
 * ------------------------------------------------------------------------ */
router.use((err, req, res, next) => {
  if (err instanceof BizError) {
    res.status(400).json({ code: err.code, msg: err.message, data: null });
    return;
  }
  res.status(500).json({ code: ERR.SERVER, msg: err.message || '面板内部错误', data: null });
});

module.exports = router;
