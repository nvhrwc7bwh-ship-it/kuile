/**
 * 亏了 · 正式上线版 · 支付接口（押金）
 * ---------------------------------------------------------------------------
 * 【接口说明】
 *   POST /api/pay/create     创建押金支付订单，返回小程序调起支付的参数
 *   POST /api/pay/abort      支付失败 / 取消 → 软作废未付局（不扣信用分）
 *   GET  /api/pay/order/:id 查询订单状态
 *   POST /api/pay/notify    微信支付回调（这个接口不需要登录，要验签）
 *
 * 【重要】notify 是微信服务器调你的，必须：
 *   · 公网可访问（HTTPS）
 *   · 验签
 *   · 快速返回（微信要求 5 秒内响应，否则会重复通知）
 *   · 幂等（重复通知不能重复处理）
 */
const express = require('express');
const db = require('../db');
const config = require('../config');
const { requireAuth } = require('../middleware/auth');
const { ok, BizError, ERR, newId, newTradeNo } = require('../utils');
const wechatPay = require('../services/wechatPay');
const flagService = require('../services/flagService');
const payErrorLog = require('../services/payErrorLog');
const logger = require('../logger');

const router = express.Router();

/* ---------------------------------------------------------------------------
 * 创建支付订单
 * ------------------------------------------------------------------------ */

/**
 * POST /api/pay/create
 * body: { flagId }
 *
 * 【押金总开关关闭（DEPOSIT_ENABLED=false）】
 *   不创建订单、不调微信支付，直接把这一局标记成「押金已支付（免收）」。
 *   数据库里的 deposit_amount 照常保留（名义押金），deposit_paid 记 0（实收 0）。
 *   前端据此弹「当前暂不收取押金」（应急开关，正式环境应为 true）。
 */
router.post('/create', requireAuth, async (req, res, next) => {
  let flagId = '';
  let order = null;
  try {
    flagId = (req.body && req.body.flagId) || '';
    if (!flagId) throw new BizError(ERR.PARAM, '缺少 Flag ID');

    const f = await db.queryOne('SELECT * FROM flag WHERE id = ?', [flagId]);
    if (!f) throw new BizError(ERR.NOT_FOUND, 'Flag 不存在');
    if (f.user_id !== req.userId) throw new BizError(ERR.FORBIDDEN, '这不是你的 Flag');
    if (f.status !== 'prep') throw new BizError(ERR.CONFLICT, '当前状态不能支付');

    const amount = Number(f.deposit_amount) || 0;

    /* ---- 总开关关闭：不真的收钱 ---- */
    if (!config.deposit.enabled) {
      await db.execute(
        `UPDATE flag SET deposit_status = 'paid', deposit_paid = 0 WHERE id = ?`,
        [flagId]
      );
      logger.info('押金总开关关闭，免收押金', { flagId, nominalAmount: amount });
      res.json(ok({
        free: true,
        beta: true,
        amount: 0,
        nominalAmount: amount,
        message: '当前暂不收取押金',
      }));
      return;
    }

    const paid = Number(f.deposit_paid) || 0;

    if (f.deposit_status === 'free') {
      logger.info('0 元押金局，无需支付', { flagId, amount });
      res.json(ok({
        free: true,
        amount: 0,
        message: '0 元押金，无需支付',
      }));
      return;
    }

    if (f.deposit_status === 'paid' && paid > 0) {
      throw new BizError(ERR.CONFLICT, '押金已支付过了');
    }

    if (amount <= 0) {
      await db.execute(
        `UPDATE flag SET deposit_status = 'free', deposit_paid = 0 WHERE id = ?`,
        [flagId]
      );
      res.json(ok({ free: true, amount: 0 }, '0 元押金，无需支付'));
      return;
    }

    const exist = await db.queryOne(
      `SELECT * FROM pay_order
        WHERE flag_id = ? AND status IN ('created','paying')
        ORDER BY created_at DESC LIMIT 1`,
      [flagId]
    );

    order = exist;
    if (!order) {
      const orderId = newId('ord');
      const outTradeNo = newTradeNo('KL');
      await db.execute(
        `INSERT INTO pay_order (id, flag_id, user_id, out_trade_no, amount, type, status)
         VALUES (?, ?, ?, ?, ?, 'deposit', 'created')`,
        [orderId, flagId, req.userId, outTradeNo, amount]
      );
      await db.execute(`UPDATE flag SET deposit_status = 'paying' WHERE id = ?`, [flagId]);
      order = await db.queryOne('SELECT * FROM pay_order WHERE id = ?', [orderId]);
    }

    const user = await db.queryOne('SELECT openid FROM user WHERE id = ?', [req.userId]);
    const payParams = await wechatPay.createPayment({
      outTradeNo: order.out_trade_no,
      description: `亏了 · ${f.title} 押金`,
      amountYuan: Number(order.amount),
      openid: user.openid,
      attach: JSON.stringify({ flagId, orderId: order.id }),
    });

    res.json(ok({
      free: false,
      orderId: order.id,
      outTradeNo: order.out_trade_no,
      amount: Number(order.amount),
      payParams,
    }));
  } catch (e) {
    /* 微信支付 / 系统异常 → 记日志 + 软作废，避免空进筹备期
     *   业务错误（缺参、状态冲突）不走作废，原样返回。 */
    if (flagId && !(e instanceof BizError)) {
      await payErrorLog.logPayError({
        userId: req.userId,
        flagId,
        orderId: order && order.id,
        outTradeNo: order && order.out_trade_no,
        stage: 'create',
        errMsg: e.message || '下单失败',
        errDetail: e.stack || String(e),
      });
      try {
        await flagService.abortUnpaidFlag(req.userId, flagId, '支付下单失败作废：' + (e.message || ''));
      } catch (ae) {
        logger.warn('下单失败后作废局失败', { flagId, err: ae.message });
      }
      return next(new BizError(ERR.SERVER, '支付暂时失败，请稍后再试'));
    }
    next(e);
  }
});

/**
 * POST /api/pay/abort
 * body: { flagId, reason?, stage?, errMsg? }
 *
 * 调起支付失败 / 用户取消 → 软作废未付局（不扣信用分）
 */
router.post('/abort', requireAuth, async (req, res, next) => {
  try {
    const body = req.body || {};
    const flagId = body.flagId;
    if (!flagId) throw new BizError(ERR.PARAM, '缺少 Flag ID');

    const stage = String(body.stage || 'requestPayment').slice(0, 32);
    const errMsg = String(body.errMsg || body.reason || '支付未完成').slice(0, 500);

    await payErrorLog.logPayError({
      userId: req.userId,
      flagId,
      stage,
      errMsg,
      errDetail: String(body.errDetail || '').slice(0, 2000),
    });

    /* ⚠️ 作废前先查微信：用户可能已经付了钱但回调还没到 / 前端误报失败。
       查到已支付 → 先入账，再按「已付不能作废」的既有逻辑让前端走成功路径，
       绝不作废一个已付款的局（那会让钱凭空消失）。 */
    const order = await db.queryOne(
      `SELECT * FROM pay_order
        WHERE flag_id = ? AND user_id = ? AND status IN ('created','paying')
        ORDER BY created_at DESC LIMIT 1`,
      [flagId, req.userId]
    );
    if (order) {
      const q = await wechatPay.queryOrder(order.out_trade_no);
      if (q.tradeState === 'SUCCESS') {
        await wechatPay.onPaySuccess({
          outTradeNo: order.out_trade_no,
          transactionId: q.transactionId,
          attach: '',
        });
        logger.warn('作废时发现已支付，已入账，不作废', { flagId, outTradeNo: order.out_trade_no });
        res.json(ok({ paid: true, flagId }, '支付已完成'));
        return;
      }
      /* 确未支付 → 关单，防止用户事后又付上造成悬空订单 */
      await wechatPay.closeOrder(order.out_trade_no);
    }

    const r = await flagService.abortUnpaidFlag(
      req.userId,
      flagId,
      '支付未完成作废：' + errMsg
    );
    res.json(ok(r, '已取消，请稍后再试'));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 查询订单状态
 * ------------------------------------------------------------------------ */

router.get('/order/:orderId', requireAuth, async (req, res, next) => {
  try {
    const order = await db.queryOne(
      'SELECT * FROM pay_order WHERE id = ? AND user_id = ?',
      [req.params.orderId, req.userId]
    );
    if (!order) throw new BizError(ERR.NOT_FOUND, '订单不存在');

    const settledStatuses = ['success', 'refunded', 'partial_refunded', 'closed'];
    let tradeState = order.status === 'success' ? 'SUCCESS' : 'NOTPAY';
    if (!settledStatuses.includes(order.status)) {
      const q = await wechatPay.queryOrder(order.out_trade_no);
      tradeState = q.tradeState;
      if (tradeState === 'SUCCESS' && order.status !== 'success') {
        await wechatPay.onPaySuccess({
          outTradeNo: order.out_trade_no,
          transactionId: q.transactionId,
          attach: '',
        });
      }
    }

    res.json(ok({
      orderId: order.id,
      status: order.status,
      tradeState,
      amount: Number(order.amount),
      refundAmount: Number(order.refund_amount),
      paidAt: order.paid_at,
    }));
  } catch (e) {
    next(e);
  }
});

/* ---------------------------------------------------------------------------
 * 微信支付回调
 * ------------------------------------------------------------------------ */

router.post('/notify', async (req, res, next) => {
  try {
    /* ⚠️ 必须用原始字节验签（server.js 的 express.json verify 钩子存在 req.rawBody）。
       解析后再 JSON.stringify 回去，字节会变，验签必失败。 */
    const raw = req.rawBody || '';
    const data = wechatPay.verifyAndDecryptNotify(req.headers, raw);

    /* 支付成功：event_type=TRANSACTION.SUCCESS，解密资源里带 trade_state。
       退款：event_type=REFUND.SUCCESS / REFUND.ABNORMAL / REFUND.CLOSED。 */
    const eventType = data.event_type || '';
    const isPaySuccess = eventType === 'TRANSACTION.SUCCESS'
      || (data.trade_state === 'SUCCESS' && data.out_trade_no);
    logger.info('收到微信支付回调', { eventType, tradeState: data.trade_state, refundStatus: data.refund_status });

    if (isPaySuccess) {
      if (data.trade_state && data.trade_state !== 'SUCCESS') {
        logger.warn('支付回调非 SUCCESS，不入账', { outTradeNo: data.out_trade_no, tradeState: data.trade_state });
      } else {
        await wechatPay.onPaySuccess({
          outTradeNo: data.out_trade_no,
          transactionId: data.transaction_id,
          attach: data.attach || '',
        });
      }
    } else if (eventType.startsWith('REFUND.')) {
      const refundNo = data.out_refund_no;
      const ro = refundNo
        ? await db.queryOne('SELECT id FROM refund_order WHERE out_refund_no = ?', [refundNo])
        : null;
      if (!ro) {
        logger.warn('退款回调找不到退款单', { refundNo, status: data.refund_status });
      } else if (data.refund_status === 'SUCCESS') {
        await wechatPay.applyRefundSuccess(ro.id, data);
      } else {
        /* ABNORMAL / CLOSED：查单核实并落状态（钱没退成会把 Flag 退回 paid） */
        await wechatPay.reconcileRefund(ro.id);
      }
    }

    res.json({ code: 'SUCCESS', message: '成功' });
  } catch (e) {
    logger.error('微信支付回调处理失败', { err: e.message });
    await payErrorLog.logPayError({
      stage: 'notify',
      errMsg: e.message || '回调失败',
      errDetail: e.stack || String(e),
    });
    /* 验签/业务失败返回 5xx，微信会重试（最多 15 次 / 24h），不会把钱弄丢 */
    res.status(500).json({ code: 'FAIL', message: e.message });
  }
});

module.exports = router;
