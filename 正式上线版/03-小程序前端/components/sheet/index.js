/**
 * 亏了 · 底部半屏抽屉
 * ===========================================================================
 * 【对应 demo 的 #sheet】
 *   demo 里的底部半屏浮层（筛选、分享渠道、召集令报名情况等都用它）。
 *
 * 【怎么用】
 *   WXML:
 *     <k-sheet visible="{{showSheet}}" title="筛选" bind:close="closeSheet">
 *       <view>这里放内容</view>
 *     </k-sheet>
 *
 *   JS:
 *     data: { showSheet: false }
 *     openSheet() { this.setData({ showSheet: true }); }
 *     closeSheet() { this.setData({ showSheet: false }); }
 *
 * 【属性】
 *   visible   是否显示
 *   title     标题（可选）
 *   sub       副标题（可选）
 *   closable  点遮罩能否关闭（默认 true）
 *   scrollable 可滚动模式（可选，默认 false）
 *
 *   ⚠️ 2026-12-05 新增：
 *   badge     标题左边的数字（可选，默认空 = 不显示）
 *             —— 留言半屏用它显示「一共多少条留言」，
 *                数字做成标题的样式（不是小角标），
 *                标题文字就省了（「留言」两个字不需要）。
 *   badgeIcon 数字右边的图标名（可选，默认 'list' = 三横线）
 *
 * ⚠️ 2026-12-05 新增（第二批）：
 *   scrollTop      给 scroll-view 的 scroll-top（配合 scrollable 用）
 *   scrollIntoView 给 scroll-view 的 scroll-into-view
 *                   —— 传一个元素 id，滚动到那个元素
 *                   （发送留言后要滚到最新那条，就是靠它）
 *
 * 【可滚动模式 scrollable="1"】
 *   用途：内容【可能很长】的半屏 —— 列表、留言、见证记录。
 *
 *   ⚠️【为什么必须专门做一个模式，而不是直接给 .sheet-body 加 overflow】
 *     .sheet-body 默认是 `max-height: 82vh; overflow-y: auto` ——
 *     整个抽屉（含标题）一起滚。
 *     这在「内容短」的时候没问题；但内容长的时候有两个毛病：
 *       ① 标题会跟着滚走，看不到自己在哪个半屏里
 *       ② 小程序里 <scroll-view> 放在 overflow:auto 的父容器里，
 *          手势会【穿透】到底下的页面 —— 表现就是「拖不动，
 *          底下的页面在动」。
 *
 *   所以 scrollable 模式的做法是：
 *     头部（.sheet-head）固定 → 内容进 <scroll-view> 滚 → 底部 slot 固定。
 *
 *   ⚠️【.sheet-body-scroll 里 height 和 min-height:0 一个都不能省】
 *     · 必须给【确定的 height】（不是只有 max-height）：
 *         flex 容器的子项 `flex:1` 需要一个确定的高度基准，
 *         只有 max-height 时基准是「不确定」的，
 *         scroll-view 就会退化成内容高度 → 完全滚不动。
 *     · scroll-view 必须给 `min-height: 0`：
 *         flex 子项默认 `min-height: auto`，会被内容撑开 → 同样滚不动。
 *     —— 这两个值少任何一个，用户看到的都是「卡死了，完全不能下拉」。
 * ===========================================================================
 */
Component({
  options: {
    multipleSlots: true,
    styleIsolation: 'apply-shared',
  },

  properties: {
    visible: { type: Boolean, value: false },
    title: { type: String, value: '' },
    sub: { type: String, value: '' },
    closable: { type: Boolean, value: true },
    /* ⚠️ 类型写成 [Boolean, String, Number] ——
       WXML 里写 scrollable="1" 传进来的是字符串 "1"，
       只认 Boolean 的话 "1" 会被当成 truthy 但 "0" 也会是 truthy
       （字符串 "0" 在 JS 里是真的）→ 必须用数组类型让它按数值解析。 */
    scrollable: { type: [Boolean, String, Number], value: false },
    /* ⚠️ 数字型属性用 String 收 —— 小程序的属性类型匹配比较严格，
     *   Number 类型在某些场景下会拿不到。传数字会自动转字符串。 */
    badge: { type: String, value: '' },
    badgeIcon: { type: String, value: 'list' },
    /* ⚠️ 2026-12-05 新增（第二批）：程序化滚动的两个入口
     *   scrollTop      —— 滚到第 N 像素
     *   scrollIntoView —— 滚到某个元素（传元素的 id）
     *   发送留言后要「滚到最新那条」就是靠 scrollIntoView。 */
    scrollTop: { type: Number, value: 0 },
    scrollIntoView: { type: String, value: '' },
  },

  data: {
    /* ⚠️【归一化后的开关】—— WXML 里用的是这个，不是 scrollable。
     *
     *   为什么要归一化：
     *     WXML 里写 scrollable="1"，传进组件的是【字符串 "1"】。
     *     而字符串 "0" 在 JS 里也是 truthy ——
     *     直接写 wx:if="{{scrollable}}" 的话，
     *     将来谁写了 scrollable="0" 就会变成「照样滚动」，
     *     而且这个 bug 很隐蔽（不报错，只是滚了）。
     *
     *   所以统一在这里转成真正的布尔值，WXML 只认 isScroll。
     */
    isScroll: false,
  },

  observers: {
    /* scrollable 变了 → 重新归一化 */
    scrollable(v) {
      this.setData({ isScroll: this.toBool(v) });
    },
  },

  lifetimes: {
    attached() {
      /* ⚠️ 兜底：attached 时再算一次。
         observers 理论上初始化时也会触发，但万一某个基础库版本
         没触发，isScroll 就会一直是 false —— 半屏退化成不滚动，
         而且不报错，很难查。所以这里主动算一遍。 */
      this.setData({ isScroll: this.toBool(this.data.scrollable) });
    },
  },

  methods: {
    /**
     * 把 scrollable 的各种写法统一成布尔值
     * ---------------------------------------------------------------------------
     * 接受：true / false / 1 / 0 / "1" / "0" / "true" / "false" / "" / undefined
     *
     * ⚠️ 为什么不能用 Boolean(v)：
     *   Boolean("0") === true —— 字符串 "0" 是 truthy，
     *   会让 scrollable="0" 意外开启滚动模式。
     *
     * @param {*} v
     * @returns {boolean}
     */
    toBool(v) {
      if (typeof v === 'string') {
        const s = v.trim().toLowerCase();
        if (s === '' || s === '0' || s === 'false' || s === 'no' || s === 'off') return false;
        return true;
      }
      return !!v;
    },

    onMaskTap() {
      if (this.data.closable) {
        this.triggerEvent('close');
      }
    },

    onCloseTap() {
      this.triggerEvent('close');
    },

    /* 阻止点击内容区时冒泡到遮罩 */
    noop() {},
  },
});
