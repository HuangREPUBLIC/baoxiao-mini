/**
 * 记一笔 / 修改报销（带 ?id= 是修改）。
 * 发票：主要从微信聊天记录里选 PDF（电子发票一般是别人发到微信里的），也可以拍照或从相册选图片。
 * 选完就逐个上传，提交时只带文件 id。
 * 提交按钮点下去时顺便请用户「允许接收审批结果通知」（微信规定必须在点按钮时同步弹出，所以模板 ID 提前拉好）。
 */
const api = require("../../utils/api");
const fmt = require("../../utils/format");
const app = getApp();
const MAX_FILES = 30;
let seq = 0;

Page({
  data: {
    id: "", categories: ["车费", "餐费", "其他"],
    amount: "", category: "", categoryNote: "", spentOn: fmt.today(), today: fmt.today(), reason: "",
    files: [], busy: false, tplResult: ""
  },
  async onLoad(q) {
    app.wxConfig().then((c) => this.setData({ tplResult: c.tplResult }));
    if (!q.id) return;
    wx.setNavigationBarTitle({ title: "修改报销" });
    try {
      const c = (await api.request("GET", "/claims/" + q.id)).claim;
      this.setData({
        id: c.id, amount: (c.amount / 100).toFixed(2).replace(/\.00$/, ""), category: c.category, categoryNote: c.categoryNote,
        spentOn: c.spentOn, reason: c.reason,
        files: c.files.map((f) => Object.assign({ key: ++seq, status: "done", isPdf: /pdf/.test(f.type), src: api.BASE_URL + f.url }, f))
      });
    } catch (e) {
      // 没加载到原单就不能留在这页，否则提交会变成新建一张重复的
      api.toast(api.errMsg(e, "打不开"));
      setTimeout(() => wx.navigateBack(), 1200);
    }
  },
  onAmount(e) {
    // 只留数字和一个小数点、最多两位小数
    let v = e.detail.value.replace(/[^\d.]/g, "");
    const i = v.indexOf(".");
    if (i >= 0) v = v.slice(0, i + 1) + v.slice(i + 1).replace(/\./g, "").slice(0, 2);
    this.setData({ amount: v });
    return v;
  },
  pickCat(e) { this.setData({ category: e.currentTarget.dataset.k }); },
  onNote(e) { this.setData({ categoryNote: e.detail.value }); },
  onDate(e) { this.setData({ spentOn: e.detail.value }); },
  onReason(e) { this.setData({ reason: e.detail.value }); },

  addFile() {
    if (this.data.busy) return;
    const room = MAX_FILES - this.data.files.length;
    if (room <= 0) return api.toast(`最多 ${MAX_FILES} 个文件`);
    wx.showActionSheet({
      itemList: ["从微信聊天记录选 PDF", "拍照 / 从相册选图片"],
      success: (r) => {
        if (r.tapIndex === 0) {
          wx.chooseMessageFile({
            count: Math.min(room, 20), type: "file", extension: ["pdf"],
            success: (res) => this.queue(res.tempFiles.map((f) => ({ path: f.path, name: f.name, isPdf: true, size: f.size })))
          });
        } else {
          wx.chooseMedia({
            count: Math.min(room, 9), mediaType: ["image"], sizeType: ["compressed"], sourceType: ["camera", "album"],
            success: (res) => this.queue(res.tempFiles.map((f, i) => ({ path: f.tempFilePath, name: "发票照片" + (i + 1) + ".jpg", isPdf: false, size: f.size })))
          });
        }
      }
    });
  },
  queue(list) {
    const ok = list.filter((f) => f.size <= (f.isPdf ? 20 : 10) * 1024 * 1024);
    if (ok.length < list.length) api.toast("有文件太大没加上（PDF 最大 20MB，图片 10MB）");
    const items = ok.map((f) => ({ key: ++seq, status: "up", name: f.name, isPdf: f.isPdf, localPath: f.path, src: f.path }));
    this.setData({ files: this.data.files.concat(items) });
    items.forEach((it) => this.uploadOne(it.key));
  },
  async uploadOne(key) {
    const it = this.data.files.find((f) => f.key === key);
    if (!it) return;
    this.patch(key, { status: "up" });
    try {
      const r = await api.upload(it.localPath, it.name);
      this.patch(key, { status: "done", id: r.id, name: r.name, type: r.type });
    } catch (e) {
      this.patch(key, { status: "err" });
      api.toast(api.errMsg(e, "上传失败"));
    }
  },
  patch(key, obj) {
    const i = this.data.files.findIndex((f) => f.key === key);
    if (i >= 0) this.setData({ ["files[" + i + "]"]: Object.assign({}, this.data.files[i], obj) });
  },
  tapFile(e) {
    const it = this.data.files.find((f) => f.key === e.currentTarget.dataset.key);
    if (!it) return;
    if (it.status === "err") return this.data.busy ? null : this.uploadOne(it.key);       // 失败的点一下重传
    if (it.url) api.openFile(it, this.data.files.filter((f) => f.url));
    else if (it.isPdf) wx.openDocument({ filePath: it.localPath, fileType: "pdf" });
    else wx.previewImage({ urls: [it.localPath] });
  },
  removeFile(e) {
    if (this.data.busy) return;
    this.setData({ files: this.data.files.filter((f) => f.key !== e.currentTarget.dataset.key) });
  },

  submit() {
    const d = this.data;
    if (d.busy) return;
    if (!/^\d+(\.\d{1,2})?$/.test(d.amount) || Number(d.amount) <= 0) return api.toast("请填写金额");
    if (!d.category) return api.toast("请选择类别");
    if (d.category === "其他" && !d.categoryNote.trim()) return api.toast("选了「其他」，请写明是什么费用");
    if (d.files.some((f) => f.status === "up")) return api.toast("发票还在上传，请稍等");
    if (d.files.some((f) => f.status === "err")) return api.toast("有文件上传失败，点它重传或删掉");
    // 必须在点击回调里同步发起，不能放在 await 之后
    const sub = api.subscribe([d.tplResult]);
    this.setData({ busy: true });
    sub.then(() => this.save());
  },
  async save() {
    const d = this.data;
    try {
      const body = { category: d.category, categoryNote: d.category === "其他" ? d.categoryNote.trim() : "", amount: d.amount,
        spentOn: d.spentOn, reason: d.reason.trim(), files: d.files.map((f) => f.id) };
      const r = await api.request(d.id ? "PUT" : "POST", d.id ? "/claims/" + d.id : "/claims", body);
      wx.showToast({ title: r.claim.status === "approved" ? "已记录（直接通过）" : "已提交，等待审批", icon: "none" });
      setTimeout(() => wx.navigateBack(), 700);
    } catch (e) {
      this.setData({ busy: false });
      api.toast(api.errMsg(e, "提交失败"));
    }
  }
});
