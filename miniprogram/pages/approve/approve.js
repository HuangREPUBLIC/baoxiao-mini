// 审批：待审批 / 已处理。审批人可以直接在列表里通过、驳回；只读的管理员只能看
const api = require("../../utils/api");
const fmt = require("../../utils/format");
const app = getApp();

Page({
  data: { tab: "pending", list: [], loaded: false, canAct: false, busyId: "" },
  onLoad() { app.wxConfig(); },
  onShow() { this.load(); },
  onPullDownRefresh() { this.load().then(() => wx.stopPullDownRefresh()); },
  async load() {
    const tab = this.data.tab;
    try {
      if (!(await api.ensureLogin())) return;
      const r = await api.request("GET", "/claims/approvals?tab=" + tab);
      const me = app.globalData.me || (await app.refreshMe());
      if (tab !== this.data.tab) return;      // 已经切到另一个标签了，丢掉旧结果
      this.setData({ list: r.list.map(fmt.decorate), loaded: true, canAct: me.canAct });
    } catch (e) { this.setData({ loaded: true }); api.toast(api.errMsg(e, "加载失败")); }
  },
  switchTab(e) {
    const tab = e.currentTarget.dataset.tab;
    if (tab === this.data.tab) return;
    this.setData({ tab, list: [], loaded: false });
    this.load();
  },
  open(e) { wx.navigateTo({ url: "/pages/detail/detail?id=" + e.currentTarget.dataset.id }); },
  tpl() { return [(app.globalData.wxConfig || {}).tplTodo]; },
  // 一次性订阅：点一次续一次，这样以后来了新报销能收到提醒
  remind() { api.subscribe(this.tpl()).then(() => api.toast("好的，有新报销会在微信里提醒你")); },
  approve(e) {
    const c = this.data.list[e.currentTarget.dataset.i];
    api.subscribe(this.tpl()).then(() => this.decide(c.id, "approve", { version: c.version }));
  },
  reject(e) {
    const c = this.data.list[e.currentTarget.dataset.i];
    api.subscribe(this.tpl()).then(() => wx.showModal({
      title: "驳回 " + c.userName + " 的 " + c.moneyText, editable: true, placeholderText: "驳回原因（可不填）",
      confirmText: "驳回", confirmColor: "#C9271D",
      success: (r) => { if (r.confirm) this.decide(c.id, "reject", { reason: r.content || "" }); }
    }));
  },
  async decide(id, action, body) {
    if (this.data.busyId) return;
    this.setData({ busyId: id });
    try {
      await api.request("POST", `/claims/${id}/${action}`, body);
      wx.showToast({ title: action === "approve" ? "已通过" : "已驳回", icon: "none" });
    } catch (e) { api.toast(api.errMsg(e, "操作失败")); }
    this.setData({ busyId: "" });
    this.load();
  }
});
