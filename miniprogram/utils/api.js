/**
 * 请求封装 + 登录。
 * 登录：wx.login 拿 code → 后端换 openid。绑定过的直接拿到 token（存本地，以后都带上）；
 * 没绑定的拿到 ticket，跳到绑定页填手机号 + 管理员给的 6 位绑定码。
 * 任何请求返回 401（被删除、被解绑）：清掉 token，回首页重新走一遍登录。
 */
const { BASE_URL, DEV_MOCK_OPENID } = require("../config");

const getToken = () => wx.getStorageSync("token") || "";
const setToken = (t) => (t ? wx.setStorageSync("token", t) : wx.removeStorageSync("token"));

let relaunching = false;
function onUnauthorized() {
  setToken("");
  if (relaunching) return;
  relaunching = true;
  wx.reLaunch({ url: "/pages/index/index", complete: () => { relaunching = false; } });
}

function request(method, path, data) {
  return new Promise((resolve, reject) => {
    const token = getToken();
    wx.request({
      url: BASE_URL + "/api" + path, method, data,
      header: token ? { Authorization: "Bearer " + token } : {},
      success(res) {
        const body = res.data || {};
        if (res.statusCode === 401 && token && !path.startsWith("/wx/")) { onUnauthorized(); return reject({ error: "登录已失效" }); }
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(body);
        else reject(Object.assign({ error: "请求失败（" + res.statusCode + "）" }, body, { status: res.statusCode }));
      },
      fail() { reject({ error: "网络不通，请稍后再试" }); }
    });
  });
}

function wxLoginCode() {
  if (DEV_MOCK_OPENID) return Promise.resolve("mock:" + DEV_MOCK_OPENID);
  return new Promise((resolve, reject) => wx.login({
    success: (r) => (r.code ? resolve(r.code) : reject({ error: "微信登录失败" })),
    fail: () => reject({ error: "微信登录失败，请检查网络" })
  }));
}

// 返回 true = 已登录；没绑定时跳去绑定页并返回 false
async function ensureLogin() {
  if (getToken()) return true;
  const r = await request("POST", "/wx/login", { code: await wxLoginCode() });
  if (r.token) { setToken(r.token); return true; }
  wx.reLaunch({ url: "/pages/bind/bind?ticket=" + encodeURIComponent(r.ticket) });
  return false;
}

// 上传一个本地文件（PDF 或图片），name 是原始文件名。返回 { id, name, type, size }
function upload(filePath, name) {
  return new Promise((resolve, reject) => {
    wx.uploadFile({
      url: BASE_URL + "/api/upload", filePath, name: "file",
      header: { Authorization: "Bearer " + getToken() },
      formData: { name: name || "" },
      success(res) {
        let j = {};
        try { j = JSON.parse(res.data); } catch (e) { }
        if (res.statusCode === 401) { onUnauthorized(); return reject({ error: "登录已失效" }); }
        if (res.statusCode >= 200 && res.statusCode < 300 && j.id) resolve(j);
        else reject({ error: j.error || "上传失败（" + res.statusCode + "）" });
      },
      fail() { reject({ error: "网络出错，上传失败" }); }
    });
  });
}

// 打开发票：PDF 下载后用微信自带的查看器打开（右上角可以转发、保存）；图片用大图预览
function openFile(file, allFiles) {
  if (/pdf/.test(file.type)) {
    wx.showLoading({ title: "打开中" });
    wx.downloadFile({
      url: BASE_URL + file.url,
      success(res) {
        wx.hideLoading();
        if (res.statusCode !== 200) return wx.showToast({ title: "文件打不开（可能已过期，请返回刷新）", icon: "none" });
        wx.openDocument({ filePath: res.tempFilePath, fileType: "pdf", showMenu: true });
      },
      fail() { wx.hideLoading(); wx.showToast({ title: "下载失败", icon: "none" }); }
    });
    return;
  }
  const imgs = (allFiles || [file]).filter((f) => !/pdf/.test(f.type)).map((f) => BASE_URL + f.url);
  wx.previewImage({ urls: imgs, current: BASE_URL + file.url });
}

// 一次性订阅消息：必须在用户点按钮的回调里同步调用。用户拒绝或没配模板都不影响后面的操作
function subscribe(tmplIds) {
  const ids = (tmplIds || []).filter(Boolean);
  if (!ids.length) return Promise.resolve();
  return new Promise((resolve) => wx.requestSubscribeMessage({ tmplIds: ids, complete: () => resolve() }));
}

const errMsg = (e, fb) => (e && e.error) || fb || "操作失败";
const toast = (title) => wx.showToast({ title, icon: "none", duration: 2500 });

module.exports = { request, ensureLogin, upload, openFile, subscribe, getToken, setToken, wxLoginCode, errMsg, toast, BASE_URL };
