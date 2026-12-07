/**
 * 亏了 · 正式上线版 · 微信头像昵称获取
 * ===========================================================================
 * 【这个文件解决什么】
 *   小程序要拿到用户的【微信昵称】和【微信头像】，只有一条合规路径：
 *   用户【主动点击】一个 open-type 属性的按钮，触发微信授权弹窗。
 *   —— 拿不到就一直是「新朋友」+ 首字头像。
 *
 * 【⚠️【为什么不能用 wx.getUserInfo —— 它已经废了】
 *   2021 年之后，wx.getUserInfo 不再返回昵称头像，
 *   只返回一个匿名的 openid 风格数据。
 *   官方给的替代方案是 open-type="getUserInfo"，
 *   但那个按钮【会被限制使用】（需要小程序向微信申请权限，
 *   且审核通过率极低，2022 年后基本批不下来）。
 *
 * 【所以我们用【更新的方案】—— 两个独立的组件】
 *   ① <button open-type="chooseAvatar">  → 微信官方头像选择器
 *      · 用户点一下，弹出「从微信头像 / 相册 / 拍照」选择框
 *      · 回调 wx.chooseAvatar 返回临时文件路径
 *      · ✅ 不需要任何权限申请，审核能过
 *   ② <input type="nickname">             → 微信官方昵称输入框
 *      · 输入框上方会出现「使用微信昵称」的建议气泡
 *      · 用户点一下就把微信昵称填进来
 *      · 回调是 bindchange / bindblur，值直接就是昵称
 *      · ✅ 不需要任何权限申请，审核能过
 *
 * 【为什么不做成「一次授权全拿到」】
 *   因为微信已经不给这个能力了。分成两步虽然多一次点击，
 *   但两个组件都是官方推荐、审核能过的方案。
 *
 * 【头像拿到的是临时文件 —— 必须上传】
 *   chooseAvatar 返回的是【临时路径】，小程序退出就没了。
 *   所以要传到 COS 拿永久 URL，再写进 user 表。
 *   复用 pages/editProfile 的那套：api.uploadAvatar + PUT /api/auth/profile。
 * ===========================================================================
 */

/**
 * 选微信头像
 * ---------------------------------------------------------------------------
 * ⚠️【必须在 open-type="chooseAvatar" 的按钮的 bindchooseavatar 里调用】
 *   直接在别处调 wx.chooseAvatar 会失败 —— 这个 API 只认按钮事件。
 *
 * @param {Function} callback 回调：(tempFilePath) => void，失败传 null
 */
function chooseAvatar(callback) {
  wx.chooseAvatar({
    sizeType: ['compressed'],
    sourceType: ['album', 'camera'],
    success: function (res) {
      const path = (res.avatarUrl || res.tempFilePath || '');
      callback(path || null);
    },
    fail: function () {
      /* 用户取消 —— 传 null，调用方自己决定要不要提示 */
      callback(null);
    },
  });
}

/**
 * 昵称最长字数
 * ---------------------------------------------------------------------------
 * ⚠️【为什么是 7】
 *   产品口径：用户名最长 7 个字。
 *   ——「用户第 8 个字输入不了」是靠 input 的 maxlength 实现的，
 *      不加任何提示文案、不加 toast，输不进去就是输不进去。
 *
 *   这里的数字必须跟 <input maxlength="7"> 保持一致 ——
 *   前端 maxlength 拦输入，这里拦「粘贴进来的一大段」。
 */
const NICKNAME_MAX = 7;

/**
 * 把「昵称输入框」的值整理成能存进 user 表的形态
 * ---------------------------------------------------------------------------
 * ⚠️【为什么还要过滤一遍】
 *   微信昵称输入框里，用户可以输入任何内容：
 *     · 空字符串（用户清空了）
 *     · 超长（maxlength 拦住了输入，但「使用微信昵称」气泡
 *       填进来的昵称【不受 maxlength 限制】—— 微信自己的昵称
 *       可以很长，这一条必须在这里截断）
 *     · emoji（数据库 utf8mb4 存得下，但展示要留意）
 *   后端会再 slice 兜一层，但前端先过滤能让数据更干净。
 *
 * @param {string} raw 输入框原值
 * @returns {string} 清洗后的昵称，空字符串表示「没有有效昵称」
 */
function cleanNickname(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  /* 去掉首尾空白后仍超长 → 截断 */
  if (s.length > NICKNAME_MAX) s = s.slice(0, NICKNAME_MAX);
  return s;
}

/**
 * 判断一个用户「还需不需要完善资料」
 * ---------------------------------------------------------------------------
 *   后端给的新用户默认昵称是「亏了XXXXX」、头像是默认柴犬图（都不算「没设置」，不弹）。
 *   只有老数据的「新朋友」或者没有头像，才算「还没完善」。
 *
 * @param {object} user 后端返回的 user 对象
 * @returns {boolean} true = 建议引导用户完善昵称头像
 */
function needProfile(user) {
  if (!user) return false;
  const nickname = String(user.nickname || '').trim();
  const avatar = String(user.avatarUrl || user.avatar || '').trim();
  /* 昵称是老的「新朋友」，或者压根没头像 → 算「还没完善」 */
  const nicknameMissing = !nickname || nickname === '新朋友';
  const avatarMissing = !avatar;
  return nicknameMissing || avatarMissing;
}

module.exports = {
  chooseAvatar,
  cleanNickname,
  needProfile,
  NICKNAME_MAX,
};
