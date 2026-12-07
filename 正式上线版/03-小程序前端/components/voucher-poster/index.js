/**
 * 亏了 · 立据海报（canvas 绘制）
 * ---------------------------------------------------------------------------
 * 【这个组件干什么】
 *   把「立据」画成一张竖版海报（750×1334），导出成临时图片，
 *   页面拿去存进相册 —— 用户自己拿去发朋友圈 / 小红书 / 微博。
 *
 * 【为什么必须自己画，不能「截图」】
 *   小程序没有 html2canvas 这类「DOM → 图片」的能力，
 *   想要图片，只能用 canvas 一笔一笔画。
 *
 * 【视觉风格：纸质票据 + 品牌红】
 *   参考「立据凭证」这类票据的设计：
 *     · 米白纸底 + 极细边框 + 大圆角
 *     · 顶部是「立 据」标题（字间距拉开）+ 右上角的编号
 *     · 中间用虚线分隔成几段
 *     · 底部落款
 *   —— 底色是纸，【红】只出现在三个地方：标题「立据」、「N 天」、邀请块。
 *
 * 【中间那段文案 —— 参考首页「24 小时倒计时」那块】
 *   首页筹备期主卡里有一个 .prep-clock 块：
 *     小标签（距离正式开始还有）→ 大数字 → 一句说明
 *   立据海报的中间做成同样的结构：
 *     「邀请你成为我的见证」→ 一大段正文
 *   —— 这段话是这张图真正想说的话：它既是承诺，也是邀请函。
 *
 * 【两种版】
 *   带码版（withQr = true）—— 有二维码 +「扫码见证」，发微信内
 *   无码版（withQr = false）—— 无二维码、无「微信」「扫码」字样，发小红书
 *
 * ⚠️【无码版的三条硬约束（小红书的合规要求，缺一条就违规）】
 *   ① 不含任何二维码 / 链接 / 小程序码
 *   ② 全图不出现「微信」「小程序」「扫码」字样
 *   ③ 不承诺效果（「一定瘦」「稳赚」这类会被判违规）
 *
 * 【画布尺寸的讲究】
 *   逻辑尺寸 750×1334（9:16，竖版长图），
 *   但 canvas.width 实际设成 1500×2668（2 倍图），
 *   再 ctx.scale(2,2) —— 这样导出的图在小红书上不糊。
 *
 * 【怎么用】
 *   JS:
 *     const poster = this.selectComponent('#poster');
 *     poster.render({ ... }).then(filePath => { ... });
 */

Component({
  options: {
    styleIsolation: 'apply-shared',
  },

  methods: {
    /**
     * 画一张立据海报
     * @param {object} p {
     *   name          用户昵称
     *   userCode      用户 ID 号（无码版印在底部）
     *   voucherNo     立据编号（印在右上角）
     *   title         用户的 Flag 标题
     *   days          天数
     *   startWeight   起始体重
     *   targetWeight  目标体重
     *   deposit       押金文案（如「500 元（已支付）」）
     *   depositAmount 押金数字（0 = 首次免费）
     *   timeText      立据时间
     *   withQr        true = 带码版
     *   qrUrl         带码版必填：这一局的微信小程序码（COS URL）
     *                 —— 扫码进 pages/flag/index?scene=flagId
     * }
     * @returns {Promise<string>} 临时文件路径
     */
    render: function (p) {
      const that = this;
      return new Promise(function (resolve, reject) {
        wx.createSelectorQuery()
          .in(that)
          .select('#vpCanvas')
          .fields({ node: true, size: true })
          .exec(function (res) {
            const item = res && res[0];
            if (!item || !item.node) {
              reject(new Error('拿不到 canvas 节点'));
              return;
            }
            const canvas = item.node;
            const ctx = canvas.getContext('2d');
            const W = 750;
            const H = 1334;

            /* 2 倍图：真实像素 1500×2668，绘制时按 750×1334 的坐标画 */
            canvas.width = W * 2;
            canvas.height = H * 2;
            ctx.scale(2, 2);

            /* ⚠️ 2026-12-07：带码版必须用【这一局的小程序码】
             *   旧的 qr-voucher.png 是固定网页码，扫不开这一局。
             *   现在后端 GET /api/flags/:id/wxacode 生成按局码，
             *   前端用 downloadFile 拉到本地再画进 canvas
             *   （createImage 直接吃 https 在部分机型上不稳）。 */
            loadQrForPoster(canvas, p)
              .then(function (qr) {
                if (p.withQr && !qr) {
                  return Promise.reject(new Error('二维码加载失败'));
                }
                drawPoster(ctx, W, H, p, { qr: qr });
                return new Promise(function (res2, rej2) {
                  wx.canvasToTempFilePath({
                    canvas: canvas,
                    x: 0,
                    y: 0,
                    width: W * 2,
                    height: H * 2,
                    destWidth: W * 2,
                    destHeight: H * 2,
                    fileType: 'png',
                    quality: 1,
                    success: function (r) { res2(r.tempFilePath); },
                    fail: rej2,
                  });
                });
              })
              .then(resolve)
              .catch(reject);
          });
      });
    },
  },
});

/**
 * 带码版：优先拉这一局的小程序码；无码版直接跳过
 */
function loadQrForPoster(canvas, p) {
  if (!p.withQr) return Promise.resolve(null);
  const url = p.qrUrl ? String(p.qrUrl) : '';
  if (!url) return Promise.resolve(null);

  return new Promise(function (resolve) {
    if (!wx.downloadFile) {
      loadImage(canvas, url).then(resolve);
      return;
    }
    wx.downloadFile({
      url: url,
      success: function (r) {
        if (r.statusCode === 200 && r.tempFilePath) {
          loadImage(canvas, r.tempFilePath).then(resolve);
        } else {
          console.error('[voucher-poster] 下载小程序码失败 status=' + r.statusCode);
          resolve(null);
        }
      },
      fail: function (e) {
        console.error('[voucher-poster] 下载小程序码失败', e);
        /* 退一步：直接用 https URL 试 createImage */
        loadImage(canvas, url).then(resolve);
      },
    });
  });
}

/* ---------------------------------------------------------------------------
 * 内部工具
 * ------------------------------------------------------------------------- */

/* ---- 配色：纸底 + 品牌红 ---- */
const C = {
  bg: '#EFE9E2',        /* 画布底：比卡片深一档的米色 */
  paper: '#FBF9F6',     /* 卡片纸面 */
  line: '#E4D9CC',      /* 细线 / 虚线 */
  ink: '#1C1613',       /* 主字色 */
  ink2: '#8A7F73',      /* 次要字色 */
  ink3: '#B3A79A',      /* 更淡的字色 */
  /* ---- 品牌红 ----
   * ⚠️ 全站的品牌色是橙（--brand #FF6B00），
   *    但这个产品叫「亏了」—— 立据图是要发出去的东西，
   *    用红更贴「押了押金、说话算数」的调性。
   *    红色三档：浅（点缀底）/ 主（标题、数字）/ 深（渐变收尾）。 */
  brand: '#F0413E',     /* 品牌红主色（= tokens 的 --rose） */
  brandDeep: '#C9302D', /* 品牌红深色 */
  brandLight: '#FF7A5C',/* 品牌红浅色 */
  brandTint: '#FFF1EF', /* 品牌红极浅底（邀请块用） */
  brandLine: '#F6CFCA', /* 品牌红细边框 */
};

const FONT = '"PingFang SC","Microsoft YaHei","Helvetica Neue",sans-serif';
const MONO = '"SF Mono",Menlo,Consolas,monospace';

/**
 * 加载图片
 * @param {object} canvas canvas 节点（用它的 createImage）
 * @param {string} src    图片路径（也可以是 data: URL）
 * @returns {Promise<object|null>} 加载成功给图片对象，失败给 null
 * ---------------------------------------------------------------------------
 *   ⚠️【小程序 canvas 里加载本地图片，路径规则和 <image> 标签不一样】
 *      <image src="/images/x.png">  → ✅ 能显示（绝对路径以小程序根为基准）
 *      canvas.createImage().src    → 对路径【极其敏感】，两个坑：
 *        · 绝对路径 '/images/x.png' → 部分基础库版本静默失败
 *        · 相对路径 'images/x.png'  → 在【组件】里是相对组件自身目录解析的！
 *                                   组件在 components/voucher-poster/ 下，
 *                                   所以它会去找 components/voucher-poster/images/x.png
 *                                   —— 不存在 → 加载失败
 *      一旦失败，海报上【一个码都没有】，而且【不报任何错】。
 *
 *      ⚠️ 所以本项目最稳的做法是【把二维码内联成 base64 data URL】——
 *         data: URL 没有路径解析问题，createImage 一定能加载。
 *         （二维码才 3KB，base64 后 4KB，对包体积毫无压力。）
 */
function loadImage(canvas, src) {
  return new Promise(function (resolve) {
    let img = null;
    if (canvas && canvas.createImage) img = canvas.createImage();
    else if (wx.createImage) img = wx.createImage();
    if (!img) { resolve(null); return; }
    img.onload = function () { resolve(img); };
    img.onerror = function () {
      console.error('[voucher-poster] 图片加载失败：' + String(src).slice(0, 60));
      resolve(null);
    };
    img.src = src;
  });
}

/**
 * 加载图片（多路兜底）
 * ---------------------------------------------------------------------------
 *   ⚠️【小程序 canvas 里加载本地图片，路径规则和 <image> 标签不一样】
 *      <image src="/images/x.png">  → ✅ 能显示（绝对路径以小程序根为基准）
 *      canvas.createImage().src    → 对路径【极其敏感】，两个坑：
 *        · 绝对路径 '/images/x.png' → 部分基础库版本静默失败
 *        · 相对路径 'images/x.png'  → 在【组件】里是相对组件自身目录解析的！
 *                                   组件在 components/voucher-poster/ 下，
 *                                   所以它会去找 components/voucher-poster/images/x.png
 *                                   —— 不存在 → 加载失败
 *      一旦失败，海报上【一个码都没有】，而且【不报任何错】。
 *
 *      所以按「最可能成功 → 兜底」的顺序依次尝试：
 *        ① 内联 base64 data URL  ← 最稳，没有路径解析问题
 *        ② 绝对路径直接 createImage
 *        ③ getImageInfo 换本地临时绝对路径
 *        ④ 相对路径
 */
function loadImageRobust(canvas, src, dataUrl) {
  const candidates = [];

  /* ① 内联 base64 —— 没有路径问题，一定能加载 */
  if (dataUrl) {
    candidates.push(function () {
      return loadImage(canvas, dataUrl);
    });
  }

  /* ② 绝对路径直接 createImage
   *    ⚠️ 为什么排第二：<image src="/images/x.png"> 确实能显示，
   *       说明这个路径在包内是真实存在的。 */
  candidates.push(function () {
    return loadImage(canvas, '/' + src);
  });

  /* ③ getImageInfo 把包内图片换成本地临时绝对路径 */
  candidates.push(function () {
    return new Promise(function (resolve) {
      if (!wx.getImageInfo) { resolve(null); return; }
      wx.getImageInfo({
        src: '/' + src,
        success: function (info) {
          loadImage(canvas, info.path).then(resolve);
        },
        fail: function (e) {
          console.error('[voucher-poster] getImageInfo 失败：' + src, e);
          resolve(null);
        },
      });
    });
  });

  /* ④ 相对路径（相对组件目录，一般会失败，留着试） */
  candidates.push(function () {
    return loadImage(canvas, src);
  });

  /* 依次尝试，成功即止 */
  function tryNext(i) {
    if (i >= candidates.length) return Promise.resolve(null);
    return candidates[i]().then(function (img) {
      if (img) return img;
      return tryNext(i + 1);
    });
  }

  return tryNext(0);
}

/** 圆角矩形路径 */
function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/**
 * 量一段文字的宽度
 */
function measure(ctx, text) {
  return ctx.measureText(String(text)).width;
}

/**
 * 居中画一段文字
 * ---------------------------------------------------------------------------
 *   ⚠️【为什么要自己算宽度，不能直接用 ctx.textAlign = 'center'】
 *      小程序 canvas 2d 的 textAlign 在部分机型上对中文字体有偏移，
 *      肉眼能看出「差一点点没对齐」。
 *      —— 所以统一改成【量宽度 → 算出左边界 → 用 left 对齐画】，
 *         位置是算出来的，不依赖 textAlign 的实现。
 */
function centerText(ctx, text, cx, y) {
  const w = measure(ctx, text);
  ctx.textAlign = 'left';
  ctx.fillText(String(text), cx - w / 2, y);
}

/**
 * 居中画一段「带字间距」的文字
 * ---------------------------------------------------------------------------
 *   ⚠️ 小程序的 canvas 2d 【不支持】ctx.letterSpacing，
 *      所以「立 据」这种要拉开间距的标题只能一个一个字画。
 *
 *   ⚠️【这里必须先把 textAlign 设成 left】
 *      之前这函数只算好了 start 却没改 textAlign，
 *      外层的 'center' 还生效 → 每个字各自居中一次 →
 *      整串文字整体右偏了半个字宽，肉眼看就是「没居中」。
 */
function centerSpaced(ctx, text, cx, y, spacing) {
  const chars = String(text).split('');
  let total = 0;
  chars.forEach(function (ch) {
    total += measure(ctx, ch) + spacing;
  });
  total -= spacing;

  let start = cx - total / 2;
  ctx.textAlign = 'left';
  chars.forEach(function (ch) {
    ctx.fillText(ch, start, y);
    start += measure(ctx, ch) + spacing;
  });
}

/** 细虚线分隔 */
function dashLine(ctx, x1, x2, y) {
  ctx.save();
  ctx.setLineDash([5, 9]);
  ctx.strokeStyle = C.line;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x1, y);
  ctx.lineTo(x2, y);
  ctx.stroke();
  ctx.restore();
}

/** 截断过长文字 */
function clip(s, n) {
  s = String(s || '');
  return s.length > n ? s.slice(0, n) + '…' : s;
}

/**
 * 按宽度折行（中文按字断）
 * ---------------------------------------------------------------------------
 *   canvas 2d 没有自动折行（fillText 不会换行），
 *   所以中文长句必须自己一个字一个字量宽度。
 *   ⚠️ 英文单词不该被拆开 —— 但这里的文案全是中文，
 *      夹杂的 ID / 数字都很短，拆开也读得通。
 */
function wrapText(ctx, text, maxW, font) {
  ctx.save();
  ctx.font = font;
  const chars = String(text).split('');
  const lines = [];
  let cur = '';
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const test = cur + ch;
    if (cur && ctx.measureText(test).width > maxW) {
      lines.push(cur);
      cur = ch;
    } else {
      cur = test;
    }
  }
  if (cur) lines.push(cur);
  ctx.restore();
  return lines;
}

/**
 * 邀请文案
 * ---------------------------------------------------------------------------
 *   ⚠️ 带码版和无码版【必须给不同的句子】——
 *      无码版里不能出现「扫码」两个字（小红书合规），
 *      所以最后一句要换掉，不能共用一段。
 */
function inviteCopy(p) {
  const days = p.days;
  const amt = Number(p.depositAmount) || 0;
  const dep = amt > 0 ? ('押金 ' + amt + ' 元作为赌注') : '押金 0 元作为赌注';
  const head = '我在「亏了」立下 ' + days + ' 天目标，' + dep +
    '。诚邀你来当见证官，到点监督我是否达标。';
  return p.withQr
    ? head + '扫码就位，一起看看我能不能守住这笔押金。'
    : head + '来当我的见证官，一起看看我能不能守住这笔押金。';
}

/* ---------------------------------------------------------------------------
 * 主绘制
 * ------------------------------------------------------------------------- */
function drawPoster(ctx, W, H, p, imgs) {
  /* ---- 画布底 ---- */
  ctx.fillStyle = C.bg;
  ctx.fillRect(0, 0, W, H);
  ctx.textBaseline = 'alphabetic';

  /* ---- 卡片：大圆角纸面 ---- */
  ctx.fillStyle = C.paper;
  roundRect(ctx, 24, 24, W - 48, H - 48, 48);
  ctx.fill();

  /* ---- 内框细线 ---- */
  ctx.strokeStyle = C.line;
  ctx.lineWidth = 1;
  roundRect(ctx, 56, 56, W - 112, H - 112, 26);
  ctx.stroke();

  const L = 96;        /* 内容左边界 */
  const R = W - 96;    /* 内容右边界 */
  const CW = R - L;    /* 内容宽度 */

  /* ============================ 顶部 ============================ */

  /* 右上角编号 —— 参考票据的「No.」 */
  if (p.voucherNo) {
    ctx.textAlign = 'right';
    ctx.fillStyle = C.ink2;
    ctx.font = '500 21px ' + MONO;
    ctx.fillText('ID ' + p.voucherNo, R, 118);
  }

  /* 「立 据」—— 大字 + 拉开字距 + 品牌红 */
  ctx.fillStyle = C.brand;
  ctx.font = '700 52px ' + FONT;
  centerSpaced(ctx, '立据', W / 2, 180, 24);

  /* 第一条虚线 */
  dashLine(ctx, L, R, 246);

  /* ============================ 数字区 ============================ */

  /* 标题 */
  ctx.fillStyle = C.ink;
  ctx.font = '500 30px ' + FONT;
  centerText(ctx, clip(p.title || '我立了一个 Flag', 14), W / 2, 314);

  /* 大数字（自动缩放，别溢出） */
  const big = p.startWeight + ' → ' + p.targetWeight + ' kg';
  let size = 68;
  ctx.font = '700 ' + size + 'px ' + FONT;
  while (ctx.measureText(big).width > CW && size > 38) {
    size -= 3;
    ctx.font = '700 ' + size + 'px ' + FONT;
  }
  ctx.fillStyle = C.ink;
  centerText(ctx, big, W / 2, 406);

  /* 天数 —— 品牌红 */
  ctx.fillStyle = C.brand;
  ctx.font = '600 34px ' + FONT;
  centerText(ctx, p.days + ' 天', W / 2, 466);

  /* 第二条虚线 */
  dashLine(ctx, L, R, 510);

  /* ============================
   * 邀请块（参考首页 .prep-clock 的结构）
   * ============================
   *   首页那块是：小标签 → 大数字 → 一句说明
   *   这里换成：标题 → 一大段正文
   *   —— 正文是这张图真正想说的话。
   */
  const boxY = 552;
  const boxPad = 32;
  const titleFont = '700 26px ' + FONT;
  const bodyFont = '400 22px ' + FONT;
  const bodyW = CW - boxPad * 2;

  /* 先算正文要几行 —— 才知道这个块有多高 */
  const bodyLines = wrapText(ctx, inviteCopy(p), bodyW, bodyFont);

  const titleBaseline = boxY + boxPad + 22;
  const bodyFirst = titleBaseline + 46;
  const lineH = 38;
  const bodyH = (bodyLines.length - 1) * lineH + 22;
  const boxH = boxPad + 22 + 46 + bodyH + 34;

  /* 块底：极浅的红底 + 细红边（跟倒计时块的「半透明块」一个思路） */
  ctx.fillStyle = C.brandTint;
  roundRect(ctx, L, boxY, CW, boxH, 28);
  ctx.fill();
  ctx.strokeStyle = C.brandLine;
  ctx.lineWidth = 2;
  roundRect(ctx, L, boxY, CW, boxH, 28);
  ctx.stroke();

  /* 块标题 —— 品牌红 */
  ctx.fillStyle = C.brand;
  ctx.font = titleFont;
  centerText(ctx, '邀请你成为我的见证', W / 2, titleBaseline);

  /* 正文 —— 逐行画 */
  ctx.fillStyle = C.ink2;
  ctx.font = bodyFont;
  bodyLines.forEach(function (line, i) {
    centerText(ctx, line, W / 2, bodyFirst + i * lineH);
  });

  /* 第三条虚线 */
  const dash3 = boxY + boxH + 30;
  dashLine(ctx, L, R, dash3);

  /* ============================ 键值三行 ============================ */

  const rows = [
    ['押金', p.deposit || '0 元'],
    ['监督席', '开放'],
    ['立据时间', p.timeText || '——'],
  ];
  const rowTop = dash3 + 58;
  rows.forEach(function (r, i) {
    const y = rowTop + i * 50;
    ctx.textAlign = 'left';
    ctx.fillStyle = C.ink2;
    ctx.font = '400 24px ' + FONT;
    ctx.fillText(r[0], L, y);

    ctx.textAlign = 'right';
    ctx.fillStyle = C.ink;
    ctx.font = '600 27px ' + FONT;
    ctx.fillText(String(r[1]), R, y);
  });

  /* 第四条虚线 */
  const dash4 = rowTop + 2 * 50 + 44;
  dashLine(ctx, L, R, dash4);

  /* ============================ 底部 ============================ */

  if (p.withQr && imgs.qr) {
    /* ---- 带码版：二维码 + 扫码见证 ----
     * ⚠️ 高度是算过的：底部要同时放下「二维码 + 扫码见证 + 落款」，
     *    三样叠起来正好到 H-66（落款基线）。再大一点就会压到落款上。 */
    const s = 130;
    const x = (W - s) / 2;
    const y = dash4 + 20;
    ctx.fillStyle = '#FFFFFF';
    roundRect(ctx, x, y, s, s, 16);
    ctx.fill();
    ctx.strokeStyle = C.line;
    ctx.lineWidth = 1;
    roundRect(ctx, x, y, s, s, 16);
    ctx.stroke();
    ctx.drawImage(imgs.qr, x + 9, y + 9, s - 18, s - 18);

    ctx.fillStyle = C.ink2;
    ctx.font = '400 21px ' + FONT;
    centerText(ctx, '扫码见证', W / 2, y + s + 30);
  } else {
    /* ---- 无码版：一句话 + ID ----
     * ⚠️ 不含码、不提微信、不提扫码、不承诺效果。 */
    ctx.fillStyle = C.ink;
    ctx.font = '600 30px ' + FONT;
    centerText(ctx, '谁来当我的见证官？', W / 2, dash4 + 62);

    /* ID 号 —— 别人看到这张图能搜到这个人
     * ⚠️ 这里要【明说「搜索」】—— 只印一串 ID 号，陌生人不知道那是干嘛的。 */
    if (p.userCode) {
      ctx.fillStyle = C.ink2;
      ctx.font = '400 23px ' + FONT;
      centerText(ctx, '搜索 ID：' + p.userCode + ' 找到我', W / 2, dash4 + 110);
    }
  }

  /* ============================ 落款 ============================ */
  ctx.fillStyle = C.ink3;
  ctx.font = '400 20px ' + FONT;
  centerText(ctx, '亏了 · 公开立目标，熟人见证', W / 2, H - 66);
}
