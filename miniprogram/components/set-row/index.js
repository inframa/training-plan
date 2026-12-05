// 单组训练数据行
Component({
  properties: {
    set: { type: Object, value: {} },
    type: { type: String, value: 'weight_reps' }, // weight_reps 显示重量入口（点击弹计算器）
    readonly: { type: Boolean, value: false } // 已完成训练时只读，不允许修改
  },
  methods: {
    // 重量改为计算器输入：点击后由页面弹出计算器
    onWeightTap() {
      if (this.data.readonly) return;
      this.triggerEvent('weighttap');
    },
    onReps(e) {
      if (this.data.readonly) return;
      this.triggerEvent('input', { field: 'reps', value: e.detail.value });
    },
    onRepsBlur(e) {
      if (this.data.readonly) return;
      this.triggerEvent('blur', { field: 'reps', value: e.detail.value });
    },
    onToggle() {
      if (this.data.readonly) return;
      this.triggerEvent('toggle');
    },
    onRemark() {
      if (this.data.readonly) return;
      this.triggerEvent('remark');
    },
    onCopy() {
      if (this.data.readonly) return;
      this.triggerEvent('copy');
    },
    onRemove() {
      if (this.data.readonly) return;
      this.triggerEvent('remove');
    }
  }
});
