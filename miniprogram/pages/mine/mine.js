// 我的：个人信息 + 通知（打开就算已读）。员工管理、设置审批人、导出这些在电脑网页上做
const api = require("../../utils/api");
const fmt = require("../../utils/format");
const app = getApp();

Page({
  data: { me: null, list: [], loaded: false },
  async onShow() {
    try {
      if (!(await api.ensureLogin())) return;
      const [me, n] = await Promise.all([app.refreshMe(), api.request("GET", "/notifications")]);
      this.setData({ me, initial: me.user.name.slice(0, 1), loaded: true, list: n.list.map((x) => Object.assign(x, { timeText: fmt.fmtTime(x.createdAt) })) });
      if (me.counts.unread) api.request("POST", "/notifications/read-all").catch(() => {});
    } catch (e) { this.setData({ loaded: true }); api.toast(api.errMsg(e, "加载失败")); }
  },
  open(e) {
    const id = e.currentTarget.dataset.id;
    if (id) wx.navigateTo({ url: "/pages/detail/detail?id=" + id });
  }
});
