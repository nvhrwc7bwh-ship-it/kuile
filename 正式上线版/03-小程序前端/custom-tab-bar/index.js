/**
 * 亏了 · 自定义 tabBar
 * ---------------------------------------------------------------------------
 * 原生 tabBar 无法改字号 / 角标尺寸，所以用 custom:true。
 * 角标由 utils/tabBadge 写入 unread；选中态由各 tab 页 onShow 写入 selected。
 */
Component({
  data: {
    selected: 0,
    color: '#B3A79A',
    selectedColor: '#FF6B00',
    unread: 0,
    list: [
      {
        pagePath: '/pages/index/index',
        text: '首页',
        iconPath: '/images/tab/home.png',
        selectedIconPath: '/images/tab/home-active.png',
      },
      {
        pagePath: '/pages/square/index',
        text: '广场',
        iconPath: '/images/tab/square.png',
        selectedIconPath: '/images/tab/square-active.png',
      },
      {
        pagePath: '/pages/notifs/index',
        text: '通知',
        iconPath: '/images/tab/notifs.png',
        selectedIconPath: '/images/tab/notifs-active.png',
      },
      {
        pagePath: '/pages/me/index',
        text: '我的',
        iconPath: '/images/tab/me.png',
        selectedIconPath: '/images/tab/me-active.png',
      },
    ],
  },

  methods: {
    switchTab(e) {
      const path = e.currentTarget.dataset.path;
      const index = Number(e.currentTarget.dataset.index);
      if (index === this.data.selected) return;
      wx.switchTab({ url: path });
    },
  },
});
