/**
 * 亏了 · 下拉选择器
 * ===========================================================================
 * 【对应 demo 的 <select class="select">】
 *   demo 的编辑资料页有两处 <select>：
 *     · 性别    （男 / 女 / 保密）
 *     · 所在省份（34 个省级行政区）
 *   小程序没有 <select>，但有原生 <picker mode="selector"> ——
 *   所以这里把 picker 包一层，让它长得跟 demo 的 .select 一模一样。
 *
 * 【为什么不让页面直接写 <picker>】
 *   picker 弹出的选择面板不受 WXSS 控制，但它的「触发区」可以用 .select 类控制。
 *   包一层的好处：
 *     · 页面只写 <k-picker>，样式统一，不用每页重复写 .select 的样式
 *     · 选中项回传统一走 triggerEvent('change')
 *
 * 【range 的两种写法都支持】
 *   ① 字符串数组：range="{{genders}}"          → value 是字符串本身
 *   ② 对象数组：  range="{{provinces}}" value-key="name"
 *      → 显示 name，回传 value（没给 value-key 时回传整个对象）
 *
 * 【怎么用】
 *   WXML:
 *     <k-picker label="性别" value="{{gender}}" range="{{genders}}"
 *               required bind:change="onGenderChange" />
 *
 *   JS:
 *     data: { gender: '保密', genders: ['男', '女', '保密'] }
 *     onGenderChange(e) { this.setData({ gender: e.detail.value }); }
 *
 * 【属性】
 *   label       左侧标签文字（可空，空则不渲染标签行）
 *   value       当前值
 *   range       选项数组
 *   valueKey    对象数组时取值的字段名
 *   placeholder 未选择时的占位文字
 *   disabled    是否禁用
 *   required    标签后加红色星号（对齐 demo 的 .req）
 *
 * 【事件】
 *   change  e.detail = { value: 选中的值, index: 索引, label: 显示文案 }
 * ===========================================================================
 */
Component({
  options: {
    styleIsolation: 'apply-shared',
  },

  properties: {
    label: { type: String, value: '' },
    value: { type: String, value: '' },
    range: { type: Array, value: [] },
    valueKey: { type: String, value: '' },
    placeholder: { type: String, value: '请选择' },
    disabled: { type: Boolean, value: false },
    required: { type: Boolean, value: false },
  },

  data: {
    idx: 0,
    display: '',
    /* 归一化后的选项：统一成 [{label, value}]，picker 只认这一种 */
    items: [],
    /* picker 的 range-key：对象数组时用 valueKey，字符串数组时不用 */
    rangeKey: '',
  },

  observers: {
    'range, value, valueKey': function (range, value, valueKey) {
      const list = Array.isArray(range) ? range : [];

      /* 归一化：每个选项变成 {label, value} */
      const items = list.map(function (it) {
        if (it === null || it === undefined) {
          return { label: '', value: '' };
        }
        if (typeof it === 'object') {
          const key = valueKey || 'label';
          const v = it[key];
          return {
            label: String(v === undefined || v === null ? '' : v),
            value: v === undefined || v === null ? '' : String(v),
          };
        }
        return { label: String(it), value: String(it) };
      });

      /* 找到当前值对应的下标 —— 找不到就停在第一项 */
      let idx = 0;
      if (items.length) {
        const i = items.findIndex(function (it) { return it.value === String(value); });
        idx = i >= 0 ? i : 0;
      }

      const cur = items[idx];
      this.setData({
        items: items,
        idx: idx,
        display: cur ? cur.label : '',
        rangeKey: items.length && typeof list[0] === 'object' ? (valueKey || 'label') : '',
      });
    },
  },

  methods: {
    onPickChange(e) {
      const idx = Number(e.detail.value) || 0;
      const items = this.data.items;
      const cur = items[idx] || { label: '', value: '' };
      this.setData({ idx: idx, display: cur.label });
      this.triggerEvent('change', {
        value: cur.value,
        index: idx,
        label: cur.label,
      });
    },
  },
});
