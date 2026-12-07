/* ============================================================================
 * 亏了 · 微信资料卡组件
 * ===========================================================================
 * 【这个组件解决什么】
 *   用户的昵称和头像，要从微信拿，只有一条合规路径：
 *     ① <button open-type="chooseAvatar">  → 微信官方头像选择器
 *     ② <input type="nickname">             → 点一下有「使用微信昵称」气泡
 *   —— 微信 2021 年后不再允许小程序直接读昵称头像。
 *
 * 【为什么做成组件而不是各页各写一份】
 *   要用它的有两个地方：
 *     · 登录页 —— 登录后弹一次，把微信昵称头像存下来（以后不再打扰）
 *     · 我的页 —— 用户想改的时候点名字进来改
 *   两处的字段、上传、保存逻辑完全一样，抄两份必然走形。
 *
 * 【属性】
 *   visible          是否显示
 *   initialNickname  初始昵称（打开时显示）
 *   initialAvatarUrl 初始头像 URL（打开时显示）
 *   required         true = 必须填才能走（登录后用）；false = 可以跳过（我的页用）
 *
 * 【事件】
 *   saved  { nickname, avatarUrl }  保存成功
 *   skip                             用户点了「以后再说」
 * ========================================================================== */
const api = require('../../utils/api');
const wechatUser = require('../../utils/wechatUser');

Component({
  options: {
    multipleSlots: true,
    styleIsolation: 'apply-shared',
  },

  properties: {
    visible: { type: Boolean, value: false },
    initialNickname: { type: String, value: '' },
    initialAvatarUrl: { type: String, value: '' },
    required: { type: Boolean, value: false },
  },

  data: {
    /* 昵称输入框的值 */
    nicknameText: '',
    /* 本地选好的头像临时路径（还没传 COS） */
    pickedPath: '',
    /* 头像上传中 */
    uploading: false,
    /* 整张卡在保存中 */
    saving: false,
  },

  observers: {
    /* 每次打开都重置成初始值 —— 上一次选的半成品不该留到下一次 */
    visible: function (v) {
      if (!v) return;
      this.setData({
        nicknameText: this.data.initialNickname || '',
        pickedPath: '',
        uploading: false,
        saving: false,
      });
    },
  },

  methods: {
    /* ---------------- 头像 ---------------- */

    /**
     * 选了微信头像
     * ⚠️ 拿到的是【临时路径】，小程序退出就没了 —— 必须传 COS 才有永久 URL。
     */
    onChooseAvatar(e) {
      const path = (e.detail && e.detail.avatarUrl) || '';
      if (!path) return;
      this.setData({ pickedPath: path });
    },

    /* ---------------- 昵称 ---------------- */

    onNicknameInput(e) {
      /* ⚠️【为什么要在这里截断，而不是只靠 input 的 maxlength】
       *   maxlength 只拦「用户自己敲进去的」第 8 个字。
       *   但用户点「使用微信昵称」气泡时，微信会【一次性把整个昵称填进来】，
       *   这条路径【绕过 maxlength】—— 微信昵称可以很长。
       *   所以这里统一截断，保证界面上永远看不到第 8 个字。 */
      const v = wechatUser.cleanNickname(e.detail.value);
      this.setData({ nicknameText: v });
    },

    onNicknameBlur(e) {
      this.setData({ nicknameText: wechatUser.cleanNickname(e.detail.value) });
    },

    /* ---------------- 保存 ---------------- */

    /**
     * 保存昵称 + 头像
     * ---------------------------------------------------------------------------
     *   ① 有新选的头像 → 先传 COS 拿 URL
     *   ② PUT /api/auth/profile 一次性写昵称和头像
     *   —— 一次请求搞定，不要分两次（避免头像改了昵称没改的中间态）
     */
    save() {
      if (this.data.saving || this.data.uploading) return;

      const nickname = wechatUser.cleanNickname(this.data.nicknameText);
      /* 必填模式下，昵称不能空 */
      if (this.data.required && !nickname) {
        wx.showToast({ title: '先取个昵称吧', icon: 'none' });
        return;
      }

      const that = this;
      const picked = this.data.pickedPath;

      /* 没改头像就不用传 */
      if (!picked) {
        this.doSave({ nickname: nickname || undefined });
        return;
      }

      this.setData({ uploading: true });
      api.uploadAvatar(picked)
        .then(function (res) {
          const url = res && res.url;
          if (!url) throw new Error('没拿到图片地址');
          return url;
        })
        .then(function (url) {
          that.setData({ uploading: false });
          that.doSave({ nickname: nickname || undefined, avatarUrl: url });
        })
        .catch(function (err) {
          that.setData({ uploading: false });
          wx.showToast({
            title: (err && err.message) || '头像上传失败',
            icon: 'none',
            duration: 2400,
          });
        });
    },

    /**
     * 把昵称/头像写进 user 表
     * @param {object} body { nickname?, avatarUrl? }
     */
    doSave(body) {
      const that = this;
      this.setData({ saving: true });

      api.put('/api/auth/profile', body)
        .then(function (res) {
          if (!res || res.code !== 0) {
            throw new Error((res && res.msg) || '保存失败');
          }
          that.setData({ saving: false });
          that.triggerEvent('saved', {
            nickname: body.nickname,
            avatarUrl: body.avatarUrl,
          });
        })
        .catch(function (err) {
          that.setData({ saving: false });
          wx.showToast({
            title: (err && err.message) || '保存失败，请重试',
            icon: 'none',
            duration: 2400,
          });
        });
    },

    /**
     * 跳过（只有非必填模式下才显示）
     */
    skip() {
      this.triggerEvent('skip');
    },
  },
});
