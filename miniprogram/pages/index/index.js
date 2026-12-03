// 首页：我的报销。顶部公司名称 + 本月合计 + 记一笔；审批人/管理员多一个「待审批」入口
const api = require("../../utils/api");
const fmt = require("../../utils/format");
const app = getApp();

Page({
  data: { ready: false, me: null, company: { name: "", logoUrl: "" }, list: [], monthTotal: "", pendingTotal: "", base: api.BASE_URL },
  async onShow() {
    try {
      if (!(await api.ensureLogin())) return;
      const [me, mine] = await Promise.all([app.refreshMe(), api.request("GET", "/claims/mine")]);
      const month = fmt.today().slice(0, 7);
      const inMonth = mine.list.filter((c) => c.spentOn.slice(0, 7) === month && c.status !== "rejected");
      const sum = (l) => l.reduce((s, c) => s + c.amount, 0);
      this.setData({
        ready: true, failed: false, me, company: me.company,
        list: mine.list.map(fmt.decorate),
        monthTotal: fmt.money(sum(inMonth)),
        pendingTotal: fmt.money(sum(inMonth.filter((c) => c.status === "pending")))
      });
      if (me.company.name) wx.setNavigationBarTitle({ title: me.company.name });
    } catch (e) {
      this.setData({ ready: true, failed: true });
      api.toast(api.errMsg(e, "加载失败"));
    }
  },
  retry() { this.onShow(); },
  newClaim() { wx.navigateTo({ url: "/pages/form/form" }); },
  open(e) { wx.navigateTo({ url: "/pages/detail/detail?id=" + e.currentTarget.dataset.id }); },
  goApprove() { wx.navigateTo({ url: "/pages/approve/approve" }); },
  goMine() { wx.navigateTo({ url: "/pages/mine/mine" }); }
});
