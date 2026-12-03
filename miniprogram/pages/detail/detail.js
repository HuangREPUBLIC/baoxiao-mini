// 报销详情：报销人可以修改/删除（还没审批时）；审批人可以通过/驳回
const api = require("../../utils/api");
const fmt = require("../../utils/format");
const app = getApp();

Page({
  data: { c: null, busy: false, base: api.BASE_URL },
  onLoad(q) { this.id = q.id; app.wxConfig(); },
  async onShow() {
    try {
      if (!(await api.ensureLogin())) return;
      const c = fmt.decorate((await api.request("GET", "/claims/" + this.id)).claim);
      c.files.forEach((f) => { f.src = api.BASE_URL + f.url; });
      c.decidedText = fmt.fmtTime(c.decidedAt);
      this.setData({ c });
    } catch (e) { api.toast(api.errMsg(e, "打不开这张单")); }
  },
  openFile(e) {
    const f = this.data.c.files[e.currentTarget.dataset.i];
    api.openFile(f, this.data.c.files);
  },
  edit() { wx.navigateTo({ url: "/pages/form/form?id=" + this.id }); },
  del() {
    wx.showModal({
      title: "删除这笔报销？", content: "删除后找不回来", confirmText: "删除", confirmColor: "#C9271D",
      success: async (r) => {
        if (!r.confirm) return;
        try { await api.request("DELETE", "/claims/" + this.id); wx.navigateBack(); }
        catch (e) { api.toast(api.errMsg(e, "删除失败")); }
      }
    });
  },
  // 审批人每点一次就续订一次「新报销提醒」（一次性订阅，用一次少一次）
  approve() {
    api.subscribe([(app.globalData.wxConfig || {}).tplTodo]).then(() => this.decide("approve", { version: this.data.c.version }));
  },
  reject() {
    api.subscribe([(app.globalData.wxConfig || {}).tplTodo]).then(() => wx.showModal({
      title: "驳回原因", editable: true, placeholderText: "写给报销人看（可不填）", confirmText: "驳回", confirmColor: "#C9271D",
      success: (r) => { if (r.confirm) this.decide("reject", { reason: r.content || "" }); }
    }));
  },
  async decide(action, body) {
    if (this.data.busy) return;
    this.setData({ busy: true });
    try {
      await api.request("POST", `/claims/${this.id}/${action}`, body);
      wx.showToast({ title: action === "approve" ? "已通过" : "已驳回", icon: "none" });
      await this.onShow();
    } catch (e) {
      api.toast(api.errMsg(e, "操作失败"));
      if (e.status === 409) this.onShow();
    }
    this.setData({ busy: false });
  }
});
