/**
 * 亏了 · 配色主题（品牌橙 / 暖黄）
 * ---------------------------------------------------------------------------
 * 全局令牌默认品牌橙；选「暖黄」时挂 theme-yellow（结构对齐青绿模板：
 * 浅色底 + 白卡 + 实底强调卡/主卡渐变）。
 */
const store = require('./store');

const KEY = 'uiTheme';

const THEMES = {
  orange: {
    id: 'orange',
    label: '品牌橙',
    className: 'theme-orange',
    brand: '#FF6B00',
    brandDeep: '#E85A00',
    brandLite: '#FF8A2B',
    tint: '#FFF1E4',
    bg: '#FAF7F4',
    ink: '#1C1613',
    ink4: '#B3A79A',
    tabSelected: '#FF6B00',
    tabNormal: '#B3A79A',
  },
  yellow: {
    id: 'yellow',
    label: '暖黄',
    className: 'theme-yellow',
    brand: '#D4A012',
    brandDeep: '#B8860B',
    brandLite: '#E8C03A',
    tint: '#FFF6D9',
    bg: '#FBF7EC',
    ink: '#1C1810',
    ink4: '#B3A88C',
    tabSelected: '#D4A012',
    tabNormal: '#B3A88C',
  },
};

function normalize(id) {
  return id === 'yellow' ? 'yellow' : 'orange';
}

function getId() {
  try {
    return normalize(store.get(KEY) || 'orange');
  } catch (e) {
    return 'orange';
  }
}

function get() {
  return THEMES[getId()];
}

function setId(id) {
  const next = normalize(id);
  store.set(KEY, next);
  try {
    const app = getApp();
    if (app && app.globalData) app.globalData.theme = next;
  } catch (e) { /* App 未就绪 */ }
  applyTabBar(THEMES[next]);
  return THEMES[next];
}

function applyTabBar(t) {
  try {
    wx.setTabBarStyle({
      color: t.tabNormal,
      selectedColor: t.tabSelected,
    });
  } catch (e) { /* ignore */ }
}

function applyToPage(page) {
  if (!page || typeof page.setData !== 'function') return;
  const t = get();
  page.setData({
    themeClass: t.className,
    themeId: t.id,
    themeLabel: t.label,
    themeBrand: t.brand,
    themeInk: t.ink,
    themeInk4: t.ink4,
    pageBg: t.bg,
  });
}

function pageDataSeed() {
  const t = get();
  return {
    themeClass: t.className,
    themeId: t.id,
    themeLabel: t.label,
    themeBrand: t.brand,
    themeInk: t.ink,
    themeInk4: t.ink4,
    pageBg: t.bg,
  };
}

module.exports = {
  THEMES,
  KEY,
  getId,
  get,
  setId,
  applyToPage,
  applyTabBar,
  pageDataSeed,
};
