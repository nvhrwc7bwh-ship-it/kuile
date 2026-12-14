/**
 * 亏了 · 文本页组件（协议 / 须知 / 规则说明）
 * ===========================================================================
 * 【解决什么】
 *   demo 里有一批「纯文字页」：用户协议、隐私政策、安全减重须知、押金协议。
 *   它们的结构完全一样 —— 导航栏 + 一张卡片 + 正文，
 *   只有【标题】和【正文】不同。
 *
 *   如果每个页面各写一份 WXML，就是四份一模一样的模板，
 *   以后改导航栏要改四个地方 —— 很容易漏。
 *   所以抽成一个组件，页面只传 title + content。
 *
 * 【正文怎么渲染】
 *   正文是 HTML 字符串（data/texts.js 里），用 <rich-text nodes> 渲染。
 *   rich-text 支持 h4 / p / ul / ol / li / b / table / tr / th / td / div，
 *   div 的 class 决定底色（.note / .good / .danger / .warn）。
 *
 * 【怎么用】
 *   WXML:
 *     <text-page title="用户协议" content="{{content}}" />
 *   JS:
 *     const texts = require('../../data/texts');
 *     Page({ data: { content: texts.AGREEMENT } });
 *
 * 【属性】
 *   title    页面标题（显示在导航栏）
 *   content  HTML 正文
 *   backText 返回按钮文案（默认「返回」）
 * ===========================================================================
 */
const statusBar = require('../../utils/statusBar');
const layout = statusBar.getLayout();

Component({
  options: {
    styleIsolation: 'apply-shared',
  },

  properties: {
    title: { type: String, value: '' },
    content: { type: String, value: '' },
    backText: { type: String, value: '返回' },
  },

  data: {
    statusBarHeight: layout.statusBarHeight,
    navBarHeight: layout.navBarHeight,
  },

  methods: {
    onBack() {
      const nav = require('../../utils/nav');
      nav.safeBack();
    },
  },
});
