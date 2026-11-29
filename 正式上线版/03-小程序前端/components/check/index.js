/**
 * 亏了 · 勾选框
 * ===========================================================================
 * 【对应 demo 的 <label class="check">】
 *   demo 里协议勾选长这样：
 *     <label class="check login-check on">
 *       <span class="box">{ICON.check}</span>
 *       <span>我已阅读并同意《用户协议》《隐私政策》</span>
 *     </label>
 *
 * 【为什么用原生 checkbox 却又不用它的样子】
 *   小程序原生 <checkbox> 的外观在各个平台不一样（安卓/iOS 差别明显），
 *   而且没法做成 demo 那种「圆角方框 + 品牌橙 + 打勾图标」。
 *   所以这里用 <checkbox-group> + 原生 <checkbox> 承担【交互与取值】，
 *   但把外观完全隐藏（.k-check-native），自己用 view 画出 demo 的样子。
 *   —— 交互是原生的（可点、可读、value 正确），视觉是 demo 的。
 *
 * 【怎么用】
 *   WXML:
 *     <k-check checked="{{agreed}}" bind:change="toggleAgree">
 *       我已知晓<text class="em-b">押金一经支付不退还</text>。
 *     </k-check>
 *
 *   JS:
 *     toggleAgree(e) { this.setData({ agreed: e.detail.checked }); }
 *
 * 【属性】
 *   checked   是否已勾选
 *   value     勾选后回传的值（默认 '1'）
 *   disabled  是否禁用
 *   cls       额外的类名（对齐 demo 的 .login-check / .check-on）
 *
 * 【事件】
 *   change  e.detail = { checked: true/false, value: '1' }
 * ===========================================================================
 */
Component({
  options: {
    styleIsolation: 'apply-shared',
  },

  properties: {
    checked: { type: Boolean, value: false },
    value: { type: String, value: '1' },
    disabled: { type: Boolean, value: false },
    cls: { type: String, value: '' },
  },

  data: {
    /* 原生 checkbox 的取值 —— 必须跟着 checked 走 */
    nativeValue: [],
  },

  observers: {
    checked: function (checked) {
      this.setData({ nativeValue: checked ? [this.properties.value] : [] });
    },
  },

  methods: {
    onChange(e) {
      const on = e.detail.value && e.detail.value.length > 0;
      this.triggerEvent('change', {
        checked: on,
        value: on ? this.properties.value : '',
      });
    },
  },
});
