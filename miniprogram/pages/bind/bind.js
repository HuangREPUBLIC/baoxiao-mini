// 第一次用：填手机号 + 管理员给的 6 位绑定码，把这个微信绑到自己的账号上
const api = require("../../utils/api");

Page({
  data: { ticket: "", phone: "", code: "", busy: false, company: "" },
  onLoad(q) {
    this.setData({ ticket: decodeURIComponent(q.ticket || "") });
    api.request("GET", "/settings/public").then((r) => this.setData({ company: r.name })).catch(() => { });
  },
  onPhone(e) { this.setData({ phone: e.detail.value.trim() }); },
  onCode(e) { this.setData({ code: e.detail.value.trim() }); },
  async submit() {
    const { phone, code } = this.data;
    if (!/^1\d{10}$/.test(phone)) return api.toast("请输入 11 位手机号");
    if (!/^\d{6}$/.test(code)) return api.toast("绑定码是 6 位数字");
    this.setData({ busy: true });
    try {
      let r;
      try { r = await api.request("POST", "/wx/bind", { ticket: this.data.ticket, phone, code }); }
      catch (e) {
        if (e.status !== 401) throw e;
        // 在这个页面停太久，票据过期了（10 分钟）：重新 wx.login 拿一张再试一次
        const again = await api.request("POST", "/wx/login", { code: await api.wxLoginCode() });
        if (again.token) r = again;
        else { this.setData({ ticket: again.ticket }); r = await api.request("POST", "/wx/bind", { ticket: again.ticket, phone, code }); }
      }
      api.setToken(r.token);
      wx.showToast({ title: "绑定成功" });
      setTimeout(() => wx.reLaunch({ url: "/pages/index/index" }), 600);
    } catch (e) {
      this.setData({ busy: false });
      wx.showModal({ title: "绑定没成功", content: api.errMsg(e), showCancel: false });
    }
  }
});
