/**
 * 见证信用到账卡
 * ---------------------------------------------------------------------------
 * 大数字 + 一句说明 +「知道了」；不跳转其它页。
 */
Component({
  properties: {
    visible: { type: Boolean, value: false },
    title: { type: String, value: '见证信用已到账' },
    subtitle: { type: String, value: '' },
    delta: { type: Number, value: 0 },
    deltaText: { type: String, value: '+0' },
  },

  methods: {
    noop() {},
    onAck() {
      this.triggerEvent('ack');
    },
  },
});
