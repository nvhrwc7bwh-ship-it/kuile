/**
 * 亏了 · 分段控件
 * ===========================================================================
 * 【对应 demo 的 <div class="seg">】
 *   demo 的分段控件：
 *     <div class="seg">
 *       <button class="on">推荐</button>
 *       <button>关注的人</button>
 *       <button>招募中</button>
 *     </div>
 *
 * 【为什么要包一层】
 *   1. demo 的 .seg 是【flex 容器 + 一排 button】，每个 button flex:1 等分。
 *      如果每页都手写这一串 <button wx:for>，既啰嗦又容易漏样式。
 *   2. demo 的选中态是给 button 加 .on 类；包一层后页面只写
 *      value="{{view}}" items="{{views}}"，选中态由组件统一维护。
 *
 * 【怎么用】
 *   WXML:
 *     <k-seg items="{{views}}" value="{{view}}" bind:change="onViewChange" />
 *
 *   JS:
 *     data: { view: 'rec', views: [{ key:'rec', label:'推荐' }, ...] }
 *     onViewChange(e) { this.setData({ view: e.detail.value }); }
 *
 * 【属性】
 *   items    数组，元素可以是字符串，也可以是 {key, label}
 *   value    当前选中的 key（或字符串）
 *   cls      额外的类名（对齐 demo 的 .sq-seg / .notif-seg）
 *
 * 【事件】
 *   change  e.detail = { value: 选中的 key, index: 索引, label: 显示文案 }
 * ===========================================================================
 */
Component({
  options: {
    styleIsolation: 'apply-shared',
  },

  properties: {
    items: { type: Array, value: [] },
    value: { type: String, value: '' },
    cls: { type: String, value: '' },
  },

  data: {
    /* 归一化后的选项：统一成 [{key, label}] */
    list: [],
  },

  observers: {
    items: function (items) {
      const list = (Array.isArray(items) ? items : []).map(function (it) {
        if (it === null || it === undefined) return { key: '', label: '' };
        if (typeof it === 'object') {
          const k = it.key !== undefined ? it.key : it.value;
          const l = it.label !== undefined ? it.label : it.name;
          return {
            key: String(k === undefined || k === null ? '' : k),
            label: String(l === undefined || l === null ? '' : l),
          };
        }
        return { key: String(it), label: String(it) };
      });
      this.setData({ list: list });
    },
  },

  methods: {
    onTap(e) {
      const key = e.currentTarget.dataset.key;
      if (key === this.properties.value) return;
      const index = Number(e.currentTarget.dataset.index) || 0;
      const cur = this.data.list[index];
      this.triggerEvent('change', {
        value: key,
        index: index,
        label: cur ? cur.label : '',
      });
    },
  },
});
