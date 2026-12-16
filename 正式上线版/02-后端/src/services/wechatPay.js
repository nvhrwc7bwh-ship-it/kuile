/**
 * 亏了 · 正式上线版 · 微信支付服务（押金）
 * ===========================================================================
 * 【小白须知】这个文件负责「收钱和退钱」。
 *
 * 【关键概念】
 *   · 商户号 (mch_id)   —— 你的微信支付商户平台账号的编号
 *   · APIv3 密钥        —— 32 位字符串，用来给报文加密签名，极其重要，泄露=钱被刷
 *   · 证书序列号        —— 平台证书的编号，用来验证微信回调是不是真的
 *   · 商户证书私钥      —— 用来给你发给微信的请求签名
 *   · 订单号 out_trade_no —— 你自己生成的每笔订单的唯一编号
 *
 * 【最重要的安全原则】
 *   ❶ 金额以「分」为单位传，不要传「元」—— 传错一位就是 100 倍损失。
 *   ❷ 回调必须验签，没验签的回调一律拒绝。
 *   ❸ 回调必须幂等 —— 微信会重复通知，同一订单只能处理一次。
 *   ❹ 退款只能原路退回，不能转账到余额。
 *
 * 【前置条件】微信支付商户平台必须完成全部认证，否则这些接口调不通。
 * ===========================================================================
 */
const crypto = require('crypto');
const https = require('https');
const config = require('../config');
const logger = require('../logger');
const db = require('../db');

/* ---------------------------------------------------------------------------
 * 工具
 * ------------------------------------------------------------------------ */

/** 元 → 分（务必用整数，避免浮点误差） */
function toCents(yuan) {
  return Math.round(Number(yuan) * 100);
}

/** 分 → 元 */
function toYuan(cents) {
  return cents / 100;
}

/** 商户私钥：优先读文件，其次读环境变量 */
function getPrivateKey() {
  if (config.pay.privateKeyPath) {
    try {
      const fs = require('fs');
      const path = require('path');
      const p = path.isAbsolute(config.pay.privateKeyPath)
        ? config.pay.privateKeyPath
        : path.resolve(process.cwd(), config.pay.privateKeyPath);
      if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8');
    } catch (e) {
      logger.error('读取商户私钥文件失败', { err: e.message });
    }
  }
  return config.pay.privateKey || '';
}

/**
 * 生成 RSA 签名（RSA2 / SHA256withRSA）
 * @param {string} message 待签名内容
 * @param {string} [keyOverride] 已读出的私钥（避免重复读文件）
 */
function sign(message, keyOverride) {
  const key = keyOverride || getPrivateKey();
  if (!key) throw new Error('缺少商户私钥，无法签名');
  const sign = crypto.createSign('RSA-SHA256');
  sign.update(message, 'utf8');
  return sign.sign(key, 'base64');
}

/**
 * 构造 Authorization 头（微信支付 APIv3）
 */
function buildAuthHeader(method, urlPath, timestamp, nonceStr, body, privateKey) {
  const message = `${method}\n${urlPath}\n${timestamp}\n${nonceStr}\n${body}\n`;
  const signature = sign(message, privateKey);
  return `WECHATPAY2-SHA256-RSA2048 mchid="${config.pay.mchId}",nonce_str="${nonceStr}",signature="${signature}",timestamp="${timestamp}",serial_no="${config.pay.serialNo}"`;
}

/**
 * 通用 HTTPS 请求
 */
function httpRequest({ method, urlPath, body, headers = {} }) {
  return new Promise((resolve, reject) => {
    const url = new URL(`https://api.mch.weixin.qq.com${urlPath}`);
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const nonceStr = crypto.randomBytes(16).toString('hex');
    const payload = body ? JSON.stringify(body) : '';

    const opts = {
      method,
      hostname: url.hostname,
      path: url.pathname + url.search,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'kuile-api/1.0',
        ...headers,
      },
    };
    if (payload) {
      opts.headers['Content-Length'] = Buffer.byteLength(payload);
    }
    /* ⚠️ 私钥可能配在【文件路径】上（WECHAT_PAY_PRIVATE_KEY_PATH），
     *   此时 config.pay.privateKey 是空串。所以这里必须用 getPrivateKey() 判断，
     *   不能只看 config.pay.privateKey —— 否则整个 Authorization 头会被跳过，
     *   微信支付接口必然返回「未签名」。
     *   ⚠️ 签名串用 url.pathname + url.search（含查询串）——
     *   GET 查单带 ?mchid=，少了 search 就会「签名错误」。 */
    const privateKey = getPrivateKey();
    if (config.pay.serialNo && privateKey) {
      opts.headers['Authorization'] = buildAuthHeader(method, url.pathname + url.search, timestamp, nonceStr, payload, privateKey);
    } else {
      logger.warn('微信支付请求未带签名', {
        hasSerial: !!config.pay.serialNo,
        hasPrivateKey: !!privateKey,
      });
    }

    const req = https.request(opts, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = data ? JSON.parse(data) : null; } catch (e) { parsed = { raw: data }; }
        resolve({
          httpStatus: res.statusCode,
          body: parsed,
          raw: data,
          wxRequestId: res.headers['request-id'] || '',
        });
      });
    });
    req.on('error', (e) => resolve({ httpStatus: 0, body: null, raw: '', wxRequestId: '', netError: e.message }));
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * 调微信支付接口 + 留痕（成功失败都记 pay_api_log）
 *   非 2xx 一律抛错，并带上 wxCode / wxRequestId，便于定位。
 * @param {object} p
 * @param {string} p.api 业务名（jsapi/query/close/refund/query_refund），仅用于留痕
 */
async function request({ method, urlPath, body, headers = {}, api = '', outTradeNo = '', outRefundNo = '' }) {
  const started = Date.now();
  const res = await httpRequest({ method, urlPath, body, headers });
  const costMs = Date.now() - started;
  const b = res.body || {};
  const wxCode = b.code || (res.netError ? 'NET_ERROR' : '');

  /* 留痕：请求体去掉可能的敏感字段后记下（押金场景本就没有敏感字段，这里从简） */
  try {
    await db.execute(
      `INSERT INTO pay_api_log
         (id, direction, api, method, url_path, out_trade_no, out_refund_no,
          http_status, wx_code, wx_request_id, req_body, resp_body, cost_ms)
       VALUES (?, 'out', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'pal_' + crypto.randomBytes(12).toString('hex'),
        String(api || '').slice(0, 64), method, String(urlPath).slice(0, 255),
        String(outTradeNo || '').slice(0, 64), String(outRefundNo || '').slice(0, 64),
        res.httpStatus || 0, String(wxCode).slice(0, 64), String(res.wxRequestId || '').slice(0, 128),
        body ? JSON.stringify(body).slice(0, 4000) : null,
        (res.raw || '').slice(0, 4000), costMs,
      ]
    );
  } catch (e) {
    logger.warn('支付接口留痕失败', { api, err: e.message });
  }

  if (res.httpStatus >= 200 && res.httpStatus < 300) return res.body;

  const msg = b.message || res.netError || (res.raw || '').slice(0, 300);
  const err = new Error(`微信支付接口 ${res.httpStatus || 'NET'}：${msg}`);
  err.httpStatus = res.httpStatus;
  err.wxCode = wxCode;
  err.wxRequestId = res.wxRequestId;
  throw err;
}

/* ---------------------------------------------------------------------------
 * 下单（JSAPI / 小程序支付）
 * ------------------------------------------------------------------------ */

/**
 * 创建押金支付订单，返回小程序端调起支付所需参数
 *
 * @param {object} p
 * @param {string} p.outTradeNo 商户订单号
 * @param {string} p.description 商品描述
 * @param {number} p.amountYuan 金额（元）
 * @param {string} p.openid 付款人 openid
 * @param {string} p.attach 附加数据（回调时原样返回）
 * @returns {Promise<object>} { timeStamp, nonceStr, package, signType, paySign }
 */
async function createPayment({ outTradeNo, description, amountYuan, openid, attach }) {
  const amount = toCents(amountYuan);
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new Error(`支付金额非法：${amountYuan} 元`);
  }

  const body = {
    appid: config.wechat.appid,
    mchid: config.pay.mchId,
    description,
    out_trade_no: outTradeNo,
    time_expire: new Date(Date.now() + 30 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    notify_url: config.pay.notifyUrl,
    amount: { total: amount, currency: 'CNY' },
    payer: { openid },
    attach: attach || '',
  };

  const resp = await request({ method: 'POST', urlPath: '/v3/pay/transactions/jsapi', body, api: 'jsapi', outTradeNo });

  /* 调起支付所需的 5 个参数 */
  const nonceStr = crypto.randomBytes(16).toString('hex');
  const timeStamp = Math.floor(Date.now() / 1000).toString();
  const packageStr = `prepay_id=${resp.prepay_id}`;

  /* 调起支付签名串必须含 appId（官方四行：appId\ntimeStamp\nnonceStr\npackage\n）
   *   少了 appId → 微信客户端报「支付验证签名失败」 */
  if (!config.wechat.appid) throw new Error('缺少 WECHAT_APPID，无法生成调起支付签名');
  const signMessage = `${config.wechat.appid}\n${timeStamp}\n${nonceStr}\n${packageStr}\n`;
  const paySign = sign(signMessage);

  return {
    timeStamp,
    nonceStr,
    package: packageStr,
    signType: 'RSA',
    paySign,
  };
}

/* ---------------------------------------------------------------------------
 * 退款
 * ------------------------------------------------------------------------ */

/**
 * 申请退款（押金退还 / 失败扣收）
 *
 * @param {object} p
 * @param {string} p.outTradeNo 原商户订单号
 * @param {string} p.refundNo    商户退款单号（每笔退款唯一）
 * @param {number} p.amountYuan  退款金额（元）
 * @param {string} p.reason      退款原因
 * @returns {Promise<object>}
 */
async function refund({ outTradeNo, refundNo, amountYuan, totalYuan, reason }) {
  /* ⚠️ amount.total 是【原订单总金额】，不是本次退款额，且必填 ——
   *   官方：填错或填 0 会被判定参数非法而拒绝退款。 */
  const total = toCents(totalYuan);
  const refundCents = toCents(amountYuan);
  if (!Number.isInteger(total) || total <= 0) throw new Error(`退款缺少原订单金额：${totalYuan}`);
  if (!Number.isInteger(refundCents) || refundCents <= 0 || refundCents > total) {
    throw new Error(`退款金额非法：${amountYuan} / 原单 ${totalYuan}`);
  }
  const body = {
    out_trade_no: outTradeNo,
    out_refund_no: refundNo,
    reason: (reason || '押金退还').slice(0, 80),
    notify_url: config.pay.notifyUrl,
    amount: {
      refund: refundCents,
      total,
      currency: 'CNY',
    },
  };
  return request({ method: 'POST', urlPath: '/v3/refund/domestic/refunds', body, api: 'refund', outTradeNo, outRefundNo: refundNo });
}

/**
 * 查询退款状态（按商户退款单号）
 */
async function queryRefund(refundNo) {
  return request({
    method: 'GET',
    urlPath: `/v3/refund/domestic/refunds/${encodeURIComponent(refundNo)}`,
    api: 'query_refund',
    outRefundNo: refundNo,
  });
}

/* ---------------------------------------------------------------------------
 * 回调验签
 * ------------------------------------------------------------------------ */

/**
 * 验证微信回调签名 + 解密资源
 *
 * ⚠️ 这是安全关键。必须验签通过才处理业务。
 *
 * @param {object} headers HTTP 头（wechatpay-timestamp 等）
 * @param {string} rawBody 原始请求体（不能先 JSON.parse，要用原文验签）
 * @returns {object} 解密后的业务数据
 */
/** 验签用的微信支付公钥：优先 WECHAT_PAY_PLATFORM_CERT，其次读公钥文件 */
function getVerifyKey() {
  if (config.pay.platformCert) return config.pay.platformCert;
  if (config.pay.publicKeyPath) {
    const fs = require('fs');
    const path = require('path');
    const p = path.isAbsolute(config.pay.publicKeyPath)
      ? config.pay.publicKeyPath
      : path.resolve(process.cwd(), config.pay.publicKeyPath);
    if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8');
  }
  return '';
}

function verifyAndDecryptNotify(headers, rawBody) {
  const timestamp = headers['wechatpay-timestamp'];
  const nonce = headers['wechatpay-nonce'];
  const signature = headers['wechatpay-signature'];
  const serial = headers['wechatpay-serial'];

  if (!timestamp || !nonce || !signature) {
    throw new Error('回调缺少验签请求头');
  }
  if (!rawBody) {
    /* 没拿到原始字节一定验不过（解析后重拼的字节和原文不一致）—— 直接判错，
       而不是用重拼的字节蒙混。 */
    throw new Error('回调缺少原始报文，无法验签');
  }

  /* 时间戳防重放：超过 5 分钟的回调直接拒 */
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) {
    throw new Error('回调时间戳超出有效范围');
  }

  /* 验签公钥的编号必须和回调头一致（配了公钥 ID 才校验）——
     防止用错证书时「验签居然通过」的假阳性。 */
  if (config.pay.publicKeyId && serial && serial !== config.pay.publicKeyId) {
    throw new Error(`回调证书序列号不匹配：${serial}`);
  }

  const message = `${timestamp}\n${nonce}\n${rawBody}\n`;
  const key = getVerifyKey();
  if (!key) {
    throw new Error('缺少微信支付公钥/平台证书，无法验签');
  }
  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(message, 'utf8');
  const ok = verifier.verify(key, signature, 'base64');
  if (!ok) {
    throw new Error('回调验签失败');
  }

  const payload = JSON.parse(rawBody);
  if (!payload.resource) {
    /* 没有加密资源的通知直接返回原文 */
    return payload;
  }

  /* AEAD 解密：ciphertext 是 base64，要先解成字节再切出末尾 16 字节的 authTag。
     ⚠️ 不能对 base64 字符串直接 slice —— 那样切的是字符不是字节，必然解密失败。 */
  const { ciphertext, nonce: cNonce, associated_data: aad } = payload.resource;
  const cipherBuf = Buffer.from(ciphertext, 'base64');
  const authTag = cipherBuf.slice(cipherBuf.length - 16);
  const encData = cipherBuf.slice(0, cipherBuf.length - 16);
  const key3 = Buffer.from(config.pay.apiV3Key, 'utf8');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key3, Buffer.from(cNonce, 'utf8'));
  decipher.setAuthTag(authTag);
  if (aad) decipher.setAAD(Buffer.from(aad, 'utf8'));
  const decrypted = Buffer.concat([decipher.update(encData), decipher.final()]);
  const resource = JSON.parse(decrypted.toString('utf8'));
  /* 把外层的 event_type / resource_type 一并带出，供路由区分支付成功 / 退款 */
  return Object.assign({ event_type: payload.event_type, resource_type: payload.resource_type }, resource);
}

/* ---------------------------------------------------------------------------
 * 高层封装：押金收取 / 退还
 * ------------------------------------------------------------------------ */

/**
 * 押金支付成功后的账务处理（幂等）
 *
 * @param {object} p
 * @param {string} p.outTradeNo 商户订单号
 * @param {string} p.transactionId 微信交易号
 * @param {string} p.attach 附加数据（JSON，含 flagId）
 */
async function onPaySuccess({ outTradeNo, transactionId, attach }) {
  return db.transaction(async (tx) => {
    /* 幂等：已处理过就直接返回 */
    const order = await tx.queryOne(
      'SELECT * FROM pay_order WHERE out_trade_no = ? FOR UPDATE',
      [outTradeNo]
    );
    if (!order) throw new Error(`订单不存在：${outTradeNo}`);
    if (order.status === 'success') {
      logger.info('支付回调重复，已跳过', { outTradeNo });
      return { duplicated: true, order };
    }

    await tx.execute(
      `UPDATE pay_order
          SET status = 'success', wx_trade_state = 'SUCCESS', transaction_id = ?, paid_at = NOW()
        WHERE id = ?`,
      [transactionId, order.id]
    );

    /* 押金入账流水 */
    await tx.execute(
      `INSERT INTO deposit_ledger (id, flag_id, user_id, type, amount, reason, order_id)
       VALUES (?, ?, ?, 'in', ?, '押金缴入', ?)`,
      ['led_' + crypto.randomBytes(12).toString('hex'), order.flag_id, order.user_id, order.amount, order.id]
    );

    /* 更新 Flag 的押金状态 */
    if (order.flag_id) {
      await tx.execute(
        `UPDATE flag SET deposit_status = 'paid', deposit_paid = ? WHERE id = ?`,
        [order.amount, order.flag_id]
      );
    }

    logger.info('押金支付成功', { outTradeNo, amount: order.amount });
    return { duplicated: false, orderId: order.id, flagId: order.flag_id, amount: order.amount };
  });
}

/**
 * 押金退还（达标全额退 / 失败部分退）
 *
 * @param {object} p
 * @param {string} p.flagId
 * @param {number} p.refundAmount 退还金额（元）
 * @param {string} p.reason
 * @returns {Promise<object>}
 */
async function refundDeposit({ flagId, refundAmount, reason, source = 'settle', sourceRef = '', operator = 'system' }) {
  const amount = Math.round(Number(refundAmount) * 100) / 100;
  if (!(amount > 0)) return { skipped: true, reason: '无需退还' };

  /* 1. 选单 + 落库退款单：加行锁，避免结算与客诉补退并发时都通过余额检查、重复退款。
   *     已退金额用 refund_order 里【非失败】的退款单汇总，不看 pay_order.refund_amount
   *     （后者只在退款成功回调后才加）。 */
  const prepared = await db.transaction(async (tx) => {
    /* success（从没退过）或 partial_refunded（退过一部分，客诉补退要继续打到同一单） */
    const order = await tx.queryOne(
      `SELECT * FROM pay_order
        WHERE flag_id = ? AND type = 'deposit' AND status IN ('success','partial_refunded')
        ORDER BY paid_at DESC LIMIT 1
        FOR UPDATE`,
      [flagId]
    );
    if (!order) return { skipped: true, reason: '没有可退的押金订单' };

    const agg = await tx.queryOne(
      `SELECT COALESCE(SUM(amount), 0) AS s FROM refund_order
        WHERE order_id = ? AND status <> 'failed'`,
      [order.id]
    );
    const already = Math.round(Number(agg.s || 0) * 100) / 100;
    const remain = Math.round((Number(order.amount) - already) * 100) / 100;
    if (amount > remain + 0.001) {
      throw new Error(`退还金额 ${amount} 超过可退余额 ${remain}`);
    }

    const refundNo = 'rf' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
    const refundOrderId = 'rfo_' + crypto.randomBytes(12).toString('hex');
    await tx.execute(
      `INSERT INTO refund_order
         (id, order_id, flag_id, user_id, out_trade_no, out_refund_no, amount, reason, source, source_ref, operator, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      [refundOrderId, order.id, flagId, order.user_id, order.out_trade_no, refundNo,
        amount, String(reason || '押金退还').slice(0, 80), source, String(sourceRef || '').slice(0, 64), operator]
    );
    await tx.execute(`UPDATE flag SET deposit_status = 'refunding' WHERE id = ?`, [flagId]);
    return { order, refundNo, refundOrderId };
  });

  if (prepared.skipped) {
    logger.warn('押金退还：找不到可退订单', { flagId });
    return prepared;
  }

  /* 2. 调微信申请退款。amount.total 传【原订单金额】。 */
  let res;
  try {
    await db.execute(`UPDATE refund_order SET attempts = attempts + 1 WHERE id = ?`, [prepared.refundOrderId]);
    res = await refund({
      outTradeNo: prepared.order.out_trade_no,
      refundNo: prepared.refundNo,
      amountYuan: amount,
      totalYuan: Number(prepared.order.amount),
      reason,
    });
  } catch (e) {
    /* 申请被拒：标记退款单 failed，Flag 退回 paid（钱还在，等人工/补偿重试）。
       不抛错中断结算 —— 结算要照常写信用分、生成记录卡。 */
    await db.execute(
      `UPDATE refund_order SET status = 'failed', last_error = ? WHERE id = ?`,
      [String(e.message || '').slice(0, 500), prepared.refundOrderId]
    );
    await db.execute(`UPDATE flag SET deposit_status = 'paid' WHERE id = ?`, [flagId]);
    throw e;
  }

  /* 3. 受理成功：按微信返回的 status 落状态（PROCESSING 还没真退到，不写 pay_order.refund_amount）。
   *     真正到账 / 失败以退款回调或查单为准（reconcileRefund）。 */
  const wxStatus = (res && res.status) || 'PROCESSING';
  await db.execute(
    `UPDATE refund_order SET status = ?, refund_id = ? WHERE id = ?`,
    [wxStatus === 'SUCCESS' ? 'success' : 'processing', (res && res.refund_id) || '', prepared.refundOrderId]
  );
  if (wxStatus === 'SUCCESS') {
    await applyRefundSuccess(prepared.refundOrderId);
  }

  logger.info('押金退还已受理', { flagId, refundAmount: amount, refundNo: prepared.refundNo, wxStatus });
  return { refundNo: prepared.refundNo, status: wxStatus, amount };
}

/**
 * 退款成功后落账（退款回调 / 查单确认到账后调，幂等）
 *   只有这里才写 pay_order.refund_amount 和出账流水 —— 以「真的退到了」为准。
 */
async function applyRefundSuccess(refundOrderId, notifyRaw) {
  return db.transaction(async (tx) => {
    const ro = await tx.queryOne('SELECT * FROM refund_order WHERE id = ? FOR UPDATE', [refundOrderId]);
    if (!ro) throw new Error(`退款单不存在：${refundOrderId}`);
    if (ro.status === 'success' && ro.success_at) {
      return { duplicated: true };
    }
    await tx.execute(
      `UPDATE refund_order SET status = 'success', success_at = NOW(), notify_raw = ? WHERE id = ?`,
      [notifyRaw ? JSON.stringify(notifyRaw).slice(0, 4000) : ro.notify_raw || null, refundOrderId]
    );
    const order = await tx.queryOne('SELECT * FROM pay_order WHERE id = ? FOR UPDATE', [ro.order_id]);
    const newRefunded = Math.round((Number(order.refund_amount || 0) + Number(ro.amount)) * 100) / 100;
    const fully = newRefunded >= Number(order.amount) - 0.001;
    await tx.execute(
      `UPDATE pay_order SET refund_amount = ?, status = ?, refunded_at = NOW() WHERE id = ?`,
      [newRefunded, fully ? 'refunded' : 'partial_refunded', order.id]
    );
    await tx.execute(
      `INSERT INTO deposit_ledger (id, flag_id, user_id, type, amount, reason, order_id)
       VALUES (?, ?, ?, 'out', ?, ?, ?)`,
      ['led_' + crypto.randomBytes(12).toString('hex'), ro.flag_id, ro.user_id, ro.amount,
        String(ro.reason || '押金退还').slice(0, 100), order.id]
    );
    if (ro.flag_id) {
      await tx.execute(
        `UPDATE flag SET deposit_status = ? WHERE id = ?`,
        [fully ? 'refunded' : 'part_refunded', ro.flag_id]
      );
    }
    logger.info('退款到账已落账', { refundOrderId, flagId: ro.flag_id, amount: ro.amount, fully });
    return { duplicated: false, fully };
  });
}

/**
 * 对账单笔退款：查微信实际状态并落账。供退款回调和定时补偿调用。
 */
async function reconcileRefund(refundOrderId) {
  const ro = await db.queryOne('SELECT * FROM refund_order WHERE id = ?', [refundOrderId]);
  if (!ro) return { skipped: true };
  if (ro.status === 'success') return { status: 'success' };
  const q = await queryRefund(ro.out_refund_no);
  const st = q && q.status;
  if (st === 'SUCCESS') {
    await applyRefundSuccess(refundOrderId);
    return { status: 'success' };
  }
  const map = { PROCESSING: 'processing', CLOSED: 'closed', ABNORMAL: 'abnormal' };
  const next = map[st] || ro.status;
  await db.execute(`UPDATE refund_order SET status = ? WHERE id = ?`, [next, refundOrderId]);
  if (next === 'closed' || next === 'abnormal') {
    /* 没退成，Flag 退回 paid，等人工处理 */
    await db.execute(`UPDATE flag SET deposit_status = 'paid' WHERE id = ?`, [ro.flag_id]);
  }
  return { status: next };
}

/**
 * 查询订单状态（前端主动查，用于支付后轮询）
 */
async function queryOrder(outTradeNo) {
  try {
    const res = await request({
      method: 'GET',
      urlPath: `/v3/pay/transactions/out-trade-no/${encodeURIComponent(outTradeNo)}?mchid=${config.pay.mchId}`,
      api: 'query',
      outTradeNo,
    });
    return { tradeState: res.trade_state, transactionId: res.transaction_id || '' };
  } catch (e) {
    logger.error('查询订单失败', { outTradeNo, err: e.message });
    return { tradeState: 'UNKNOWN', error: e.message };
  }
}

/**
 * 关闭订单（作废未付局前调用，防止用户事后又付上）
 *   已关 / 已支付 / 不存在都当幂等成功，不抛错阻断业务。
 */
async function closeOrder(outTradeNo) {
  try {
    await request({
      method: 'POST',
      urlPath: `/v3/pay/transactions/out-trade-no/${encodeURIComponent(outTradeNo)}/close`,
      body: { mchid: config.pay.mchId },
      api: 'close',
      outTradeNo,
    });
    return { closed: true };
  } catch (e) {
    logger.warn('关单失败（忽略）', { outTradeNo, err: e.message, wxCode: e.wxCode });
    return { closed: false, error: e.message };
  }
}

module.exports = {
  createPayment,
  refund,
  refundDeposit,
  applyRefundSuccess,
  reconcileRefund,
  queryRefund,
  queryOrder,
  closeOrder,
  onPaySuccess,
  verifyAndDecryptNotify,
  toCents,
  toYuan,
};
