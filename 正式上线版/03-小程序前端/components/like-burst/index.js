/**
 * 点赞小烟花
 * ---------------------------------------------------------------------------
 * 父页面传 x/y 必须是【视口坐标】（clientX / clientY），
 * 因为根节点用 position:fixed。
 * 若误传 pageX，页面一滚动特效就会飘到别处，看起来像「没效果」。
 */
Component({
  properties: {
    show: { type: Boolean, value: false },
    x: { type: Number, value: 0 },
    y: { type: Number, value: 0 },
  },

  data: {
    playing: false,
    dots: [],
  },

  observers: {
    show: function (v) {
      if (v) this._play();
    },
  },

  lifetimes: {
    detached: function () {
      if (this._timer) clearTimeout(this._timer);
    },
  },

  methods: {
    _play: function () {
      const that = this;
      if (this._timer) clearTimeout(this._timer);

      const colors = ['#FF6B00', '#FF8A3D', '#FFB347', '#FF6B00', '#FFD4A8', '#FF9F1A', '#FF8A3D'];
      const dots = [];
      for (let i = 0; i < 16; i++) {
        dots.push({
          i: i,
          a: Math.round((360 / 16) * i + (i % 2 === 0 ? -5 : 7)),
          c: colors[i % colors.length],
          cls: i % 4 === 0 ? 'big' : (i % 3 === 0 ? 'tiny' : ''),
        });
      }

      this.setData({ playing: true, dots: dots });

      this._timer = setTimeout(function () {
        that.setData({ playing: false });
        that.triggerEvent('done');
      }, 820);
    },
  },
});
