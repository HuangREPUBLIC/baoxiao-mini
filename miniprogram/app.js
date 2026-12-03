// 全局只放一份「当前用户」缓存，各页面 onShow 时用 refreshMe() 刷新
const api = require("./utils/api");

App({
  globalData: { me: null, wxConfig: null },
  async refreshMe() {
    const r = await api.request("GET", "/me");
    this.globalData.me = r;
    return r;
  },
  // 订阅消息模板 ID 由后端配置（.env 的 WX_TPL_TODO / WX_TPL_RESULT），拉一次缓存起来
  async wxConfig() {
    if (!this.globalData.wxConfig) {
      try { this.globalData.wxConfig = await api.request("GET", "/wx/config"); }
      catch (e) { return { tplTodo: "", tplResult: "" }; }
    }
    return this.globalData.wxConfig;
  }
});
