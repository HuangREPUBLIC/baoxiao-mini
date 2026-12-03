"use strict";
/**
 * 费用报销 — 手机网页 / 电脑网页 / 装到主屏的 PWA 共用这一套前端。
 *
 * 员工平时用微信小程序（miniprogram/ 目录）；这套网页主要给电脑用：管理员管员工、任命审批人、改公司名称和 logo，
 * 审批人审批、月底统计、导出。员工在电脑上也能登录记一笔（PDF 发票直接拖进来）。
 *
 * 无构建步骤的原生 JS，全局 state 存数据，go(view,id) 切页，A.* 是所有 onclick 的命名空间，
 * v 开头的函数返回一段 HTML 字符串。权限以服务端为准，这里只负责隐藏没权限的入口。
 * 登录：手机号 + 密码（管理员加人时初始密码 123456）；token 存 localStorage，不过期。
 * 为了照顾老手机内核，不用可选链 ?. 和 ?? 这类新语法。
 */

/* ================= 常量 ================= */
const TOKEN_KEY = "bx_token";
const APP_NAME = "费用报销";

// 类别和它的固定颜色：列表图标、统计彩条、图例都用这一个颜色，前后对得上（服务端只认这三个）。
// 选「其他」时必须写明是什么费用（categoryNote）
const CATEGORIES = [
  { k: "车费", c: "#3A67CE", ic: "car" },
  { k: "餐费", c: "#DB3F74", ic: "bowl" },
  { k: "其他", c: "#64748B", ic: "dots" }
];
const STATUS = { pending: ["待审批", "warn"], approved: ["已通过", "ok"], rejected: ["已驳回", "off"], settled: ["已报销", "done"] };

const lsGet = k => { try { return localStorage.getItem(k); } catch (e) { return null; } };
const lsSet = (k, v) => { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { } };

/* ================= 状态 ================= */
let state = {
  token: lsGet(TOKEN_KEY),
  // canView：看得到审批/统计（审批人 + 管理员）；canAct：能真的审批、确认已报销（只有审批人）
  me: null, counts: { toApprove: 0, unread: 0 }, canView: false, canAct: false, approvers: [],
  // 公司名称和 logo：管理员在「我的 → 公司名称和 logo」里设，没设就都是空的（登录前也要显示，单独拉）
  company: { name: "", logoUrl: "" },
  mine: null, mineFilter: "all",
  approvals: { tab: "pending", list: null },
  stats: { month: "", data: null, open: {} }, settlements: null,
  claim: null,
  form: null, approvers: null, lastApproverId: "", approversAt: 0,
  notifs: null,
  lastExport: null, staffList: null
};
const TOP_VIEWS = ["home", "approve", "stats", "mine"];
// 审批人的名字（最多两个，任意一个批了就算；还没任命时由管理员审批）
const approverName = () => (state.approvers.length ? state.approvers.map(a => a.name).join(" 或 ") : "管理员");
let route = { v: "home", id: null };
let backStack = [];           // 子页面（记一笔/详情/通知）的返回栈
let showWelcome = false;
let modalState = null;
let lightbox = null;
let deferredInstall = null;
let pollTimer = null;

const isMobileDevice = () => /iPhone|iPad|iPod|Android|Mobile|HarmonyOS/i.test(navigator.userAgent || "")
  || (navigator.maxTouchPoints > 1 && window.matchMedia && window.matchMedia("(pointer:coarse)").matches);
const isStandalone = () => (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches)
  || window.navigator.standalone === true;
const isIOS = () => /iPhone|iPad|iPod/i.test(navigator.userAgent || "")
  || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

/* ================= 工具 ================= */
const $ = id => document.getElementById(id);
const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pad = n => String(n).padStart(2, "0");
const sleep = ms => new Promise(r => setTimeout(r, ms));
const me = () => state.me;
const cap99 = n => n > 99 ? "99+" : String(n);
const initials = s => { s = s || ""; return s.length > 2 ? s.slice(-2) : s; };
const errMsg = (e, fb) => (e && (e.error || e.message)) || fb || "操作失败";

function todayStr() { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function monthStr() { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; }
// 2026-09-10 → 今年显示「9月10日」，往年带上年份
function fmtDate(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd || "");
  if (!m) return ymd || "";
  return (+m[1] === new Date().getFullYear() ? "" : m[1] + "年") + `${+m[2]}月${+m[3]}日`;
}
function fmtDateFull(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd || "");
  return m ? `${m[1]}年${+m[2]}月${+m[3]}日` : (ymd || "");
}
function fmtMonth(ym) { const m = /^(\d{4})-(\d{2})$/.exec(ym || ""); return m ? `${m[1]}年${+m[2]}月` : (ym || ""); }
function fmtStamp(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fmtTime(ms) {
  if (!ms) return "";
  const diff = Date.now() - ms;
  if (diff < 60000) return "刚刚";
  if (diff < 3600000) return Math.floor(diff / 60000) + "分钟前";
  if (diff < 86400000) return Math.floor(diff / 3600000) + "小时前";
  const d = new Date(ms);
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
// 金额统一以「分」为单位在前后端传递
function money(cents) {
  const n = Math.round(cents || 0);
  const parts = (Math.abs(n) / 100).toFixed(2).split(".");
  return (n < 0 ? "-" : "") + "¥" + parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "." + parts[1];
}
// 大号金额：¥ 和角分小一号，整数部分更醒目
function moneyHtml(cents, cls) {
  const s = money(cents).replace("¥", "");
  const neg = s.charAt(0) === "-";
  const parts = s.replace("-", "").split(".");
  return `<span class="money ${cls || ""}">${neg ? "-" : ""}<span class="cur">¥</span>${parts[0]}<span class="dec">.${parts[1]}</span></span>`;
}
const sumOf = list => list.reduce((s, c) => s + c.amount, 0);
const catOf = k => CATEGORIES.find(x => x.k === k) || { k, c: "#64748B", ic: "dots" };
// 「其他（打印资料）」：其他类别把说明带上
const catText = c => c.categoryText || c.category;
function catStyle(k) {
  const hex = catOf(k).c, n = parseInt(hex.slice(1), 16);
  return `--c:${hex};--cs:rgba(${n >> 16},${(n >> 8) & 255},${n & 255},.13)`;
}
function toast(s, sticky) {
  const m = $("msg"); m.textContent = s; m.classList.add("show");
  clearTimeout(toast._t);
  if (!sticky) toast._t = setTimeout(() => m.classList.remove("show"), 2600);
}

/* ================= 图标（线条图标，currentColor 跟主题色走） ================= */
const ICONS = {
  receipt: `<path d="M6 3.5h12a1 1 0 0 1 1 1V21l-2.5-1.6L14 21l-2-1.6L10 21l-2.5-1.6L5 21V4.5a1 1 0 0 1 1-1z"/><path d="M9 8.5h6M9 12h6M9 15.5h3.5"/>`,
  approve: `<circle cx="12" cy="12" r="8.5"/><path d="M8.2 12.3l2.6 2.6 5-5.3"/>`,
  stats: `<path d="M5 20V13M10.5 20V8M16 20V11M20.5 20V5"/><path d="M3.5 20.5h18" stroke-width="1.4"/>`,
  mine: `<circle cx="12" cy="8" r="3.6"/><path d="M4.8 20a7.2 7.2 0 0 1 14.4 0"/>`,
  staff: `<circle cx="9.5" cy="8" r="3.2"/><path d="M3.8 19.5a5.7 5.7 0 0 1 11.4 0"/><path d="M18 8.5v5M15.5 11h5"/>`,
  bell: `<path d="M6 9.5a6 6 0 0 1 12 0c0 4 1.4 5.6 1.4 5.6H4.6S6 13.5 6 9.5Z"/><path d="M10 19a2 2 0 0 0 4 0"/>`,
  plus: `<path d="M12 5v14M5 12h14"/>`,
  check: `<path d="M5 12.5l4.2 4.2L19 7"/>`,
  camera: `<path d="M4 8.5A1.5 1.5 0 0 1 5.5 7h2.2l1.4-2h5.8l1.4 2h2.2A1.5 1.5 0 0 1 20 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z"/><circle cx="12" cy="12.8" r="3.3"/>`,
  image: `<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><circle cx="9" cy="9.5" r="1.6"/><path d="M20.5 15.5l-5-5-9 9"/>`,
  file: `<path d="M14 3.5H7A1.5 1.5 0 0 0 5.5 5v14A1.5 1.5 0 0 0 7 20.5h10a1.5 1.5 0 0 0 1.5-1.5V8z"/><path d="M14 3.5V8h4.5"/>`,
  trash: `<path d="M3.5 6h17M8.5 6V4h7v2M6 6l1 14h10l1-14M10 10.5v5.5M14 10.5v5.5"/>`,
  edit: `<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>`,
  download: `<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5"/><path d="M5 19.5h14"/>`,
  retry: `<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 5v6h-6"/>`,
  chev: `<path d="M9.5 6l6 6-6 6"/>`,
  down: `<path d="M6.5 9.5 12 15l5.5-5.5"/>`,
  building: `<path d="M4.5 20.5V5a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v15.5M14.5 9.5h4a1 1 0 0 1 1 1v10M3 20.5h18"/><path d="M8 8h3M8 11.5h3M8 15h3"/>`,
  back: `<path d="M14.5 5.5 8 12l6.5 6.5"/>`,
  install: `<rect x="7" y="2.5" width="10" height="19" rx="2.2"/><path d="M12 7.5v7M9 11.5l3 3 3-3"/>`,
  car: `<path d="M3.5 15.5v-3l2-5a1.5 1.5 0 0 1 1.4-1h10.2a1.5 1.5 0 0 1 1.4 1l2 5v3a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1z"/><path d="M3.5 12.5h17"/><circle cx="7.5" cy="16.5" r="1.8"/><circle cx="16.5" cy="16.5" r="1.8"/>`,
  box: `<path d="M12 3.2l7.6 4.3v9L12 20.8l-7.6-4.3v-9L12 3.2z"/><path d="M4.5 7.6L12 12l7.6-4.4M12 12v8.6"/>`,
  gear: `<circle cx="12" cy="12" r="3.2"/><path d="M12 3v2.6M12 18.4V21M3 12h2.6M18.4 12H21M5.6 5.6l1.9 1.9M16.5 16.5l1.9 1.9M5.6 18.4l1.9-1.9M16.5 7.5l1.9-1.9"/>`,
  bolt: `<path d="M13 3 5.5 13.5H12L11 21l7.5-10.5H12z"/>`,
  bowl: `<path d="M4 11h16a8 8 0 0 1-16 0z"/><path d="M9.5 7.5c0-1.6 1-1.6 1-3.2M13.5 7.5c0-1.6 1-1.6 1-3.2"/>`,
  pen: `<path d="M4 20h4L19 9l-4-4L4 16z"/>`,
  dots: `<circle cx="6" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="18" cy="12" r="1.4"/>`
};
const icon = k => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"
  stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[k] || ""}</svg>`;
const APP_ICON = `<svg viewBox="0 0 512 512" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <defs><linearGradient id="bx-lg" x1="60" y1="30" x2="440" y2="490" gradientUnits="userSpaceOnUse">
    <stop stop-color="#4AA5FF"/><stop offset=".55" stop-color="#3A67CE"/><stop offset="1" stop-color="#1E4FC2"/></linearGradient></defs>
  <rect width="512" height="512" rx="116" fill="url(#bx-lg)"/>
  <path d="M170 92H342A24 24 0 0 1 366 116V420L329.3 396 292.7 420 256 396 219.3 420 182.7 396 146 420V116A24 24 0 0 1 170 92Z" fill="#fff"/>
  <path d="M206 164 256 226 306 164M256 226V346M210 254H302M210 298H302" stroke="#3A67CE" stroke-width="26" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;
// 管理员上传了公司 logo 就用它，没有就用系统图标
const appLogo = () => state.company.logoUrl ? `<img src="${esc(state.company.logoUrl)}" alt="">` : APP_ICON;

/* ================= API ================= */
async function api(method, path, body) {
  const headers = {};
  if (state.token) headers.Authorization = "Bearer " + state.token;
  const opts = { method, headers };
  if (body !== undefined) { headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
  let r;
  try { r = await fetch("/api" + path, opts); }
  catch (e) { throw { error: "网络不通，请稍后再试", network: true }; }
  if (r.status === 401 && state.token) { A.forceLogout(); throw { error: "登录已失效，请重新登录", status: 401 }; }
  let j = null; try { j = await r.json(); } catch (e) { }
  if (!r.ok) throw Object.assign(j || { error: "请求失败" }, { status: r.status });
  return j;
}
/* ================= 发票：选择、压缩、上传队列、缩略图 =================
 * 以 PDF 电子发票为主，也收照片（JPG / PNG / WebP）。电脑上拖进来或点「选择 PDF」，手机上还有「拍照」「图片」。
 * 选完就逐个上传：先出本地预览和进度条，失败的格子可重试；上传并发 3 个，按选择顺序落位。
 * PDF 原样上传（最大 20MB）；图片压成长边 2000px 的 JPEG（顺带去掉 GPS 等 EXIF）。提交报销时只带文件 id。 */
const MAX_FILES = 30;                        // 同服务端：一张报销单最多挂多少个
const PHOTO_MAX_EDGE = 2000;
const PHOTO_MAX_BYTES = 10 * 1024 * 1024;    // 同服务端单张图片上限
const PDF_MAX_BYTES = 20 * 1024 * 1024;      // 同服务端 PDF 上限
const isPdf = f => !!f && (/pdf/i.test(f.type || "") || /\.pdf$/i.test(f.name || ""));
const isHeic = f => /hei[cf]/i.test(f.type || "") || /\.hei[cf]$/i.test(f.name || "");
// 部分安卓选出的文件 type 为空，再看扩展名
const looksLikeImage = f => !!f && (/^image\//.test(f.type || "") || /\.(jpe?g|png|gif|webp|hei[cf]|bmp)$/i.test(f.name || ""));
const isImg = f => /^image\//.test(f.type || "");
const extOf = f => /pdf/.test(f.type || "") ? "PDF" : ((String(f.name || "").split(".").pop() || "文件").toUpperCase().slice(0, 5));

// 优先 createImageBitmap(按 EXIF 摆正)，不支持再用 <img>；不读成 base64，避免低端机内存爆
async function decodeImage(file) {
  if (window.createImageBitmap) {
    try { return await createImageBitmap(file, { imageOrientation: "from-image" }); } catch (e) { /* 走下面的兜底 */ }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = "async";
    await new Promise((ok, bad) => { img.onload = ok; img.onerror = bad; img.src = url; });
    return img;
  } finally { setTimeout(() => URL.revokeObjectURL(url), 0); }
}
// 压缩成 JPEG：顺带去掉 GPS 等 EXIF；透明 PNG 铺白底；用完清空画布(iOS 画布内存有上限)。GIF 保留原图
async function compressImage(file) {
  if (isPdf(file)) {
    if (file.size > PDF_MAX_BYTES) throw { error: "PDF 不能超过 20MB", noRetry: true };
    return file;
  }
  if (!looksLikeImage(file)) throw { error: "只能上传 PDF 或图片", noRetry: true };
  let src;
  try { src = await decodeImage(file); }
  catch (e) {
    throw { noRetry: true, error: isHeic(file)
      ? "这张是 HEIC 格式照片，当前浏览器打不开。请把相机的照片格式改成「兼容性最佳 / JPG」，或截图后再传"
      : "这张图片打不开，可能已损坏或格式不支持" };
  }
  const w0 = src.width, h0 = src.height;
  const scale = Math.min(1, PHOTO_MAX_EDGE / Math.max(w0, h0));
  const w = Math.max(1, Math.round(w0 * scale)), h = Math.max(1, Math.round(h0 * scale));
  const c = document.createElement("canvas"); c.width = w; c.height = h;
  const g = c.getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, w, h);
  g.imageSmoothingQuality = "high";
  g.drawImage(src, 0, 0, w, h);
  if (src.close) src.close();
  const blob = await new Promise(r => c.toBlob(r, "image/jpeg", 0.85));
  c.width = c.height = 0;
  if (blob) return blob;
  if (file.size <= PHOTO_MAX_BYTES && !isHeic(file)) return file;  // 个别浏览器 toBlob 失败时原图直传
  throw { error: "图片处理失败，请换一张试试", noRetry: true };
}
function xhrUpload(url, fd, opts) {
  opts = opts || {};
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    if (opts.holder) opts.holder.xhr = xhr;
    xhr.open("POST", url);
    xhr.setRequestHeader("Authorization", "Bearer " + state.token);
    if (opts.timeout) xhr.timeout = opts.timeout;
    if (xhr.upload && opts.onProgress) xhr.upload.onprogress = e => { if (e.lengthComputable && e.total) opts.onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      let j = null; try { j = JSON.parse(xhr.responseText); } catch (e) { }
      if (xhr.status >= 200 && xhr.status < 300 && j) return resolve(j);
      if (xhr.status === 401) A.forceLogout();
      reject({ error: (j && j.error) || `上传失败（${xhr.status}）`, fatal: xhr.status >= 400 && xhr.status < 500 });
    };
    xhr.onerror = () => reject({ error: "网络出错，上传失败" });
    xhr.ontimeout = () => reject({ error: "上传超时，网络太慢" });
    xhr.onabort = () => reject({ error: "已取消", aborted: true });
    xhr.send(fd);
  });
}
// 文件名保留原名（导出明细里 PDF 写名字），后缀跟实际格式走（服务端还会按文件内容再改一次）
function uploadName(blob, name) {
  const ext = isPdf(blob) ? "pdf" : ({ "image/png": "png", "image/webp": "webp" }[blob.type] || "jpg");
  return (String(name || "").replace(/\.[^.]*$/, "").slice(0, 80) || "发票") + "." + ext;
}
// 网络错误自动重试一次；返回服务端记下的 {id, name, type, size}
async function uploadWithRetry(it, onProgress) {
  let lastErr;
  for (let i = 0; i < 2; i++) {
    if (it.removed) throw { error: "已取消", aborted: true };
    try {
      const fd = new FormData(); fd.append("file", it.blob, uploadName(it.blob, it.name));
      const j = await xhrUpload("/api/upload", fd, { timeout: 20000 + Math.ceil(it.blob.size / 102400) * 2000, onProgress, holder: it });
      if (!j.id) throw { error: "上传失败" };
      return j;
    } catch (e) { lastErr = e; if (e.fatal || e.aborted) break; }
  }
  throw lastErr;
}

let photoPending = [];  // 还没传完（或失败）的文件，传完按选择顺序落进 state.form.files
let photoSeq = 0, compressChain = Promise.resolve();
let upActive = 0; const upWaiters = [];
async function upSlot() { if (upActive < 3) { upActive++; return; } await new Promise(r => upWaiters.push(r)); }
function upRelease() { const next = upWaiters.shift(); if (next) next(); else upActive--; }

function repaintPicker() {
  const f = state.form; if (!f) return;
  const el = $("f-photos"); if (el) el.innerHTML = pickerInner();
  const n = f.files.length + photoPending.length;
  const c = $("f-count"); if (c) c.textContent = n ? n + " 个文件" : "PDF 优先";
}
function flushPending() {
  const f = state.form;
  while (photoPending.length && photoPending[0].status === "done") f.files.push(photoPending.shift().result);
  repaintPicker();
}
async function processPhoto(it) {
  try {
    it.status = "work"; repaintPicker();
    if (!it.blob) {
      const job = compressChain.then(() => it.removed ? null : compressImage(it.file));
      compressChain = job.catch(() => { });
      it.blob = await job;
      if (it.removed || !it.blob) return;
      it.file = null;
      it.pdf = isPdf(it.blob);
      it.preview = URL.createObjectURL(it.blob);
      repaintPicker();
    }
    await upSlot();
    try {
      if (it.removed) return;
      it.status = "up"; it.pct = 0; repaintPicker();
      const r = await uploadWithRetry(it, p => {
        it.pct = p;
        const bar = document.querySelector(`#pp-${it.id} .ph-bar i`);
        if (bar) bar.style.width = Math.round(p * 100) + "%";
      });
      // 刚传完的用本地预览显示，不再下载一遍
      it.result = { id: r.id, name: r.name, type: r.type, url: it.preview, local: true };
    } finally { upRelease(); }
    it.status = "done";
  } catch (e) {
    if (it.removed) return;
    it.status = "err"; it.err = (e && e.error) || "上传失败"; it.noRetry = !!(e && e.noRetry);
    toast(it.err);
  }
  if (!it.removed) flushPending();
}
// 发票没传完或有失败时不许提交
function photosBusyMsg() {
  if (photoPending.some(it => it.status === "err")) return "有文件上传失败，请点「重试」或删掉后再提交";
  if (photoPending.length) return "发票还在上传，请稍等几秒再提交";
  return "";
}
function resetPhotoPending() {
  photoPending.forEach(it => { it.removed = true; if (it.xhr) it.xhr.abort(); if (it.preview) URL.revokeObjectURL(it.preview); });
  photoPending = [];
}

// 缩略图：图片点开大图，PDF 在新窗口打开（浏览器自带 PDF 查看器）；editable 时带删除叉
function photoThumbs(files, editable) {
  const gallery = files.filter(isImg).map(f => f.url);
  const gal = esc(JSON.stringify(gallery));
  return files.map((f, i) => {
    const x = editable ? `<button type="button" class="ph-x" aria-label="删除第 ${i + 1} 个文件" onclick="A.removeDraftPhoto(${i})">✕</button>` : "";
    if (!isImg(f)) {
      return `<div class="ph-thumb"><a class="ph-doc" href="${esc(f.url)}" target="_blank" rel="noopener" title="${esc(f.name)}" aria-label="打开 ${esc(f.name)}">${icon("file")}<span>${esc(extOf(f))}</span><span class="ph-fname">${esc(f.name)}</span></a>${x}</div>`;
    }
    return `<div class="ph-thumb"><img src="${esc(f.url)}" alt="发票 ${i + 1}" loading="lazy" decoding="async"
      data-gallery="${gal}" data-i="${gallery.indexOf(f.url)}" onclick="A.lightboxFromEl(this)"
      onerror="this.parentNode.classList.add('broken')"><span class="ph-doc ph-broken">${esc(extOf(f))}</span>${x}</div>`;
  }).join("");
}
function pendingTile(it) {
  const err = it.status === "err";
  return `<div class="ph-thumb ph-pending${err ? " is-err" : ""}" id="pp-${it.id}">
    ${it.pdf ? `<span class="ph-doc">${icon("file")}<span>PDF</span><span class="ph-fname">${esc(it.name)}</span></span>` : it.preview ? `<img src="${it.preview}" alt="">` : `<span class="ph-skel"></span>`}
    ${err ? (it.noRetry ? `<span class="ph-errmsg" title="${esc(it.err)}">无法上传</span>`
          : `<button type="button" class="ph-retry" title="${esc(it.err)}" onclick="A.retryPhoto(${it.id})">${icon("retry")}<span>重试</span></button>`)
      : `<span class="ph-bar" aria-label="上传中"><i style="width:${Math.round((it.pct || 0) * 100)}%"></i></span>`}
    <button type="button" class="ph-x" aria-label="取消这个文件" onclick="A.cancelPhoto(${it.id})">✕</button></div>`;
}
// 电脑：一整块「拖到这里，或点击选择文件」的区域（整块都能点，也能把文件拖进来）。
// 手机：「选择 PDF」+「拍照」+「图片」三个格子（拍照单独一个入口：部分手机在 multiple 时会隐藏拍照）
const FILE_ACCEPT = "application/pdf,.pdf,image/jpeg,image/png,image/webp";
function pickerInner() {
  const f = state.form;
  const full = f.files.length + photoPending.length >= MAX_FILES;
  const tiles = photoThumbs(f.files, true) + photoPending.map(pendingTile).join("");
  if (!isMobileDevice()) {
    return tiles + (full ? "" : `<label class="drop-box"><input type="file" accept="${FILE_ACCEPT}" multiple hidden onchange="A.addDraftPhotos(this)">
      <span class="drop-ic">${icon("download")}</span>
      <span class="drop-t">把发票拖到这里，或 <b>点击选择文件</b></span>
      <span class="drop-s">支持 PDF、JPG、PNG，可以一次选多个</span></label>`);
  }
  const add = (accept, attrs, ic, label) => `<label class="ph-add"><input type="file" accept="${accept}"${attrs} hidden onchange="A.addDraftPhotos(this)">
      <span class="ph-ic">${icon(ic)}</span><span>${label}</span></label>`;
  return tiles + (full ? "" : add("application/pdf,.pdf", " multiple", "file", "选择 PDF")
    + add("image/*", ' capture="environment"', "camera", "拍照") + add("image/*", " multiple", "image", "图片"));
}

/* ================= 大图查看器 =================
 * 手势参照微信/iOS 相册：滑动翻页、双指缩放、双击放大、下拉关闭、单击关闭；
 * 电脑上滚轮缩放、方向键翻页、Esc 关闭；安卓返回键先关查看器。动画用可打断的临界阻尼弹簧 */
const LB = { el: null, s: 1, tx: 0, ty: 0, trackX: 0, dy: 0, fade: 1, v: {}, raf: 0, pushed: false, ignorePop: false };
const lbRaf = window.requestAnimationFrame ? f => window.requestAnimationFrame(f) : f => setTimeout(() => f(Date.now()), 16);
const lbCaf = window.cancelAnimationFrame ? id => window.cancelAnimationFrame(id) : id => clearTimeout(id);
const lbNow = () => (window.performance && performance.now) ? performance.now() : Date.now();
function reducedMotion() { return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches); }
function lbCurImg() { return LB.el && LB.el.querySelector('.lb-slide[data-k="0"] img'); }
function lbSize() { return { w: LB.el ? LB.el.clientWidth || 1 : 1, h: LB.el ? LB.el.clientHeight || 1 : 1 }; }
// 放大后可拖动的范围
function lbBounds(s) {
  const img = lbCurImg(), { w, h } = lbSize();
  if (!img) return { x: 0, y: 0 };
  return { x: Math.max(0, (img.offsetWidth * s - w) / 2), y: Math.max(0, (img.offsetHeight * s - h) / 2) };
}
const clampN = (v, a, b) => Math.min(b, Math.max(a, v));
// 越界橡皮筋阻力
function rubber(over, dim) { const c = 0.55; return (over * dim * c) / (dim + c * Math.abs(over)); }
function rubberClamp(v, lim, dim) { return v > lim ? lim + rubber(v - lim, dim) : v < -lim ? -lim - rubber(-lim - v, dim) : v; }
// 按松手速度推算落点，px/s
function lbProject(v, d) { d = d || 0.995; return (v / 1000) * d / (1 - d); }
function lbPaint() {
  const el = LB.el; if (!el) return;
  const track = el.querySelector(".lb-track");
  if (track) track.style.transform = `translate3d(${LB.trackX}px,0,0)`;
  const img = lbCurImg();
  const shrink = 1 - Math.min(Math.abs(LB.dy) / 1400, 0.3);
  if (img) img.style.transform = `translate3d(${LB.tx}px,${LB.ty + LB.dy}px,0) scale(${LB.s * shrink})`;
  const fade = LB.fade * (1 - Math.min(Math.abs(LB.dy) / 420, 0.9));
  el.style.setProperty("--lb-bg", fade.toFixed(3));
  el.classList.toggle("lb-zoomed", LB.s > 1.01);
}
function lbAnimate(targets, opts, done) {
  lbCaf(LB.raf); LB.raf = 0;
  const keys = Object.keys(targets);
  if (reducedMotion()) { keys.forEach(k => { LB[k] = targets[k]; LB.v[k] = 0; }); lbPaint(); if (done) done(); return; }
  const w = 2 * Math.PI / ((opts && opts.response) || 0.38), t0 = lbNow();
  const tr = keys.map(k => ({ k, T: targets[k], x0: LB[k] - targets[k], v0: LB.v[k] || 0, eps: (k === "s" || k === "fade") ? 0.001 : 0.35 }));
  const step = () => {
    const t = (lbNow() - t0) / 1000; let moving = false;
    tr.forEach(a => {
      const B = a.v0 + w * a.x0, e = Math.exp(-w * t);
      const x = (a.x0 + B * t) * e, v = (a.v0 - w * B * t) * e;
      LB[a.k] = a.T + x; LB.v[a.k] = v;
      if (Math.abs(x) > a.eps || Math.abs(v) > a.eps * 40) moving = true;
    });
    if (!moving) tr.forEach(a => { LB[a.k] = a.T; LB.v[a.k] = 0; });
    lbPaint();
    if (moving && LB.el) LB.raf = lbRaf(step); else { LB.raf = 0; if (done) done(); }
  };
  LB.raf = lbRaf(step);
}
function lbSlideHtml(k) {
  const { photos, i } = lightbox, j = i + k;
  if (j < 0 || j >= photos.length) return "";
  return `<div class="lb-slide" data-k="${k}" style="left:${k * 100}%"><span class="lb-spin"></span>
    <img src="${esc(photos[j])}" alt="第 ${j + 1} 张发票" draggable="false"
      onload="this.parentNode.classList.add('ok')" onerror="this.parentNode.classList.add('bad')">
    <span class="lb-fail">图片加载失败</span></div>`;
}
function lbChrome() {
  const el = LB.el; if (!el || !lightbox) return;
  const { photos, i } = lightbox;
  el.querySelector(".lb-count").textContent = photos.length > 1 ? `${i + 1} / ${photos.length}` : "";
  // 保存按钮只对本系统的发票地址开放
  const save = el.querySelector(".lb-save"), safe = /^(\/api\/files\/|blob:)/.test(photos[i]);
  save.hidden = !safe;
  if (safe) { save.href = photos[i]; save.setAttribute("download", "发票" + (i + 1) + "." + ((/\.([a-z0-9]{2,4})(\?|$)/i.exec(photos[i]) || [])[1] || "jpg")); }
  else save.removeAttribute("href");
  el.querySelector(".lb-nav.prev").hidden = i <= 0;
  el.querySelector(".lb-nav.next").hidden = i >= photos.length - 1;
}
function lbRenderSlides() {
  LB.el.querySelector(".lb-track").innerHTML = lbSlideHtml(-1) + lbSlideHtml(0) + lbSlideHtml(1);
  // 缓存里的图可能先触发 onload
  LB.el.querySelectorAll(".lb-slide img").forEach(im => { if (im.complete && im.naturalWidth) im.parentNode.classList.add("ok"); });
  LB.s = 1; LB.tx = LB.ty = LB.trackX = LB.dy = 0; LB.v = {};
  lbChrome(); lbPaint();
}
// 翻页后挪 DOM 而不是重画，相邻图已加载不会闪
function lbShift(dir) {
  if (!lightbox || !LB.el) return;   // 翻页动画还没走完查看器就被关了
  const track = LB.el.querySelector(".lb-track");
  lightbox.i += dir;
  const gone = track.querySelector(`.lb-slide[data-k="${-dir}"]`); if (gone) gone.remove();
  const cur = track.querySelector('.lb-slide[data-k="0"]'); if (cur) { cur.dataset.k = -dir; cur.style.left = (-dir * 100) + "%"; const im = cur.querySelector("img"); if (im) im.style.transform = ""; }
  const nxt = track.querySelector(`.lb-slide[data-k="${dir}"]`); if (nxt) { nxt.dataset.k = 0; nxt.style.left = "0%"; }
  const html = lbSlideHtml(dir);
  if (html) track.insertAdjacentHTML(dir > 0 ? "beforeend" : "afterbegin", html);
  LB.s = 1; LB.tx = LB.ty = LB.trackX = LB.dy = 0; LB.v = {};
  lbChrome(); lbPaint();
}
function lbGo(dir) {
  if (!lightbox || !LB.el) return;
  const j = lightbox.i + dir;
  if (j < 0 || j >= lightbox.photos.length) {  // 到头了弹一下
    LB.v.trackX = -dir * 900; lbAnimate({ trackX: 0 }, { response: 0.3 });
    return;
  }
  if (!LB.el.clientWidth || reducedMotion()) return lbShift(dir);
  const { w } = lbSize();
  lbAnimate({ trackX: -dir * w }, { response: 0.32 }, () => lbShift(dir));
}
// 以屏幕某点为中心缩放
function lbZoomAt(px, py, s1, animate) {
  const { w, h } = lbSize();
  const cx = w / 2, cy = h / 2;
  const ix = (px - cx - LB.tx) / LB.s, iy = (py - cy - LB.ty) / LB.s;
  const b = lbBounds(s1);
  const tx = s1 <= 1 ? 0 : clampN(px - cx - s1 * ix, -b.x, b.x), ty = s1 <= 1 ? 0 : clampN(py - cy - s1 * iy, -b.y, b.y);
  if (animate) lbAnimate({ s: s1, tx, ty }, { response: 0.34 });
  else { LB.s = s1; LB.tx = tx; LB.ty = ty; lbPaint(); }
}
function lbSettle() {  // 松手后缩放拉回 1~5 倍、位置拉回边界
  const s = clampN(LB.s, 1, 5), b = lbBounds(s);
  lbAnimate({ s, tx: s <= 1 ? 0 : clampN(LB.tx, -b.x, b.x), ty: s <= 1 ? 0 : clampN(LB.ty, -b.y, b.y) }, { response: 0.36 });
}
function lbVelocity(samples) {  // 最近 100ms 的松手速度，px/s
  const now = lbNow(), rec = samples.filter(p => now - p.t < 100);
  if (rec.length < 2) return { vx: 0, vy: 0 };
  const a = rec[0], b = rec[rec.length - 1], dt = Math.max(1, b.t - a.t) / 1000;
  return { vx: (b.x - a.x) / dt, vy: (b.y - a.y) / dt };
}
function lbBindGestures(el) {
  const pts = new Map();
  let g = null, lastTap = null, tapTimer = 0;
  const mid = () => { const a = [...pts.values()]; return { x: (a[0].x + a[1].x) / 2, y: (a[0].y + a[1].y) / 2, d: Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y) || 1 }; };
  const startPinch = () => {
    const m = mid(), { w, h } = lbSize();
    g = { type: "pinch", s0: LB.s, d0: m.d, ix: (m.x - w / 2 - LB.tx) / LB.s, iy: (m.y - h / 2 - LB.ty) / LB.s };
    if (LB.trackX || LB.dy) lbAnimate({ trackX: 0, dy: 0 }, { response: 0.3 });
  };
  const startOne = (p, pending) => { g = { type: pending ? "pending" : "pan", x0: p.x, y0: p.y, tx0: LB.tx, ty0: LB.ty, track0: LB.trackX, dy0: LB.dy, t0: lbNow(), samples: [{ x: p.x, y: p.y, t: lbNow() }] }; };
  el.addEventListener("pointerdown", e => {
    if (e.target.closest("button, a") || (e.pointerType === "mouse" && e.button !== 0)) return;
    try { el.setPointerCapture(e.pointerId); } catch (err) { }
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
    lbCaf(LB.raf); LB.raf = 0;  // 按下即接住正在进行的动画
    clearTimeout(tapTimer);  // 新的按下取消待定的单击关闭
    if (pts.size === 2) startPinch();
    else if (pts.size === 1) startOne({ x: e.clientX, y: e.clientY }, true);
  });
  el.addEventListener("pointermove", e => {
    if (!pts.has(e.pointerId) || !g) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
    const { w, h } = lbSize();
    if (g.type === "pinch") {
      if (pts.size < 2) return;
      const m = mid();
      let s = g.s0 * m.d / g.d0;
      if (s > 5) s = 5 + (s - 5) * 0.25; else if (s < 1) s = Math.max(0.5, 1 - (1 - s) * 0.5);
      LB.s = s; LB.tx = m.x - w / 2 - s * g.ix; LB.ty = m.y - h / 2 - s * g.iy;
      lbPaint(); return;
    }
    const dx = e.clientX - g.x0, dy = e.clientY - g.y0;
    g.samples.push({ x: e.clientX, y: e.clientY, t: lbNow() }); if (g.samples.length > 8) g.samples.shift();
    if (g.type === "pending") {
      if (Math.hypot(dx, dy) < 8) return;
      g.type = LB.s > 1.01 ? "pan" : Math.abs(dx) > Math.abs(dy) ? "swipe" : "dismiss";
      if (g.type === "dismiss" && e.pointerType === "mouse") g.type = "swipe";
    }
    if (g.type === "pan") {
      const b = lbBounds(LB.s);
      LB.tx = rubberClamp(g.tx0 + dx, b.x, w); LB.ty = rubberClamp(g.ty0 + dy, b.y, h);
    } else if (g.type === "swipe") {
      const n = lightbox.photos.length, i = lightbox.i;
      let x = g.track0 + dx;
      if ((x > 0 && i === 0) || (x < 0 && i === n - 1)) x = rubber(x, w);
      LB.trackX = x;
    } else if (g.type === "dismiss") LB.dy = g.dy0 + dy;
    lbPaint();
  });
  const end = e => {
    if (!pts.has(e.pointerId)) return;
    const wasType = pts.get(e.pointerId).type;
    pts.delete(e.pointerId);
    if (!g) return;
    const cancelled = e.type === "pointercancel";
    if (g.type === "pinch") {
      if (pts.size === 1) { startOne([...pts.values()][0], false); return; }  // 松开一指，剩下那指接着拖
      if (!pts.size) { g = null; lbSettle(); }
      return;
    }
    if (pts.size) return;
    const { w } = lbSize();
    const v = lbVelocity(g.samples);
    const type = g.type; g = null;
    if (type === "pending") { if (!cancelled) lbTap(e.clientX, e.clientY, wasType, e.target); return; }
    if (type === "swipe") {
      const land = LB.trackX + lbProject(v.vx, 0.99);
      const n = lightbox.photos.length, i = lightbox.i;
      const dir = cancelled ? 0 : land < -w / 2 && i < n - 1 ? 1 : land > w / 2 && i > 0 ? -1 : 0;
      LB.v.trackX = v.vx;
      lbAnimate({ trackX: -dir * w }, { response: 0.32 }, () => { if (dir) lbShift(dir); });
    } else if (type === "dismiss") {
      const flick = Math.abs(v.vy) > 650 && Math.sign(v.vy) === Math.sign(LB.dy);
      if (!cancelled && (Math.abs(LB.dy) > 120 || flick)) A.closeLightbox(Math.sign(LB.dy || v.vy) || 1, v.vy);
      else { LB.v.dy = v.vy; lbAnimate({ dy: 0 }, { response: 0.3 }); }
    } else if (type === "pan") {
      const b = lbBounds(LB.s);
      LB.v.tx = v.vx; LB.v.ty = v.vy;
      lbAnimate({ tx: clampN(LB.tx + lbProject(v.vx), -b.x, b.x), ty: clampN(LB.ty + lbProject(v.vy), -b.y, b.y), s: clampN(LB.s, 1, 5) }, { response: 0.5 });
    }
  };
  el.addEventListener("pointerup", end);
  el.addEventListener("pointercancel", end);
  // 触屏自己判断双击(鼠标用 dblclick)
  function lbTap(x, y, ptype, target) {
    const now = lbNow();
    if (ptype !== "mouse" && lastTap && now - lastTap.t < 280 && Math.hypot(x - lastTap.x, y - lastTap.y) < 40) {
      clearTimeout(tapTimer); lastTap = null;
      lbZoomAt(x, y, LB.s > 1.01 ? 1 : 2.5, true);
      return;
    }
    lastTap = { t: now, x, y };
    clearTimeout(tapTimer);
    if (ptype === "mouse") { if (!target.closest("img")) A.closeLightbox(); return; }
    tapTimer = setTimeout(() => { lastTap = null; if (lightbox) A.closeLightbox(); }, 280);
  }
  el.addEventListener("dblclick", e => { if (e.target.closest("img")) lbZoomAt(e.clientX, e.clientY, LB.s > 1.01 ? 1 : 2.5, true); });
  el.addEventListener("wheel", e => {
    e.preventDefault();
    const f = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015));  // ctrlKey = 触控板捏合
    lbZoomAt(e.clientX, e.clientY, clampN(LB.s * f, 1, 5), false);
  }, { passive: false });
}
function lbKey(e) {
  if (!lightbox) return;
  if (e.key === "Escape") A.closeLightbox();
  else if (e.key === "ArrowLeft") lbGo(-1);
  else if (e.key === "ArrowRight") lbGo(1);
}
// 从缩略图位置放大出来
function lbOpenFrom(rect) {
  const img = lbCurImg();
  let ran = false;
  const run = () => {
    if (ran || !lightbox) return;
    ran = true;
    if (!LB.el || !rect || !img || !img.offsetWidth || reducedMotion()) { LB.fade = 1; lbPaint(); return; }
    const { w, h } = lbSize();
    LB.s = Math.max(0.05, Math.min(rect.width / img.offsetWidth, rect.height / img.offsetHeight));
    LB.tx = rect.left + rect.width / 2 - w / 2; LB.ty = rect.top + rect.height / 2 - h / 2; LB.fade = 0;
    lbPaint();
    lbAnimate({ s: 1, tx: 0, ty: 0, fade: 1 }, { response: 0.36 });
  };
  LB.fade = 0; lbPaint();
  if (img && img.complete && img.naturalWidth) run();
  else if (img) { img.addEventListener("load", run, { once: true }); img.addEventListener("error", run, { once: true }); setTimeout(() => { if (LB.fade === 0) run(); }, 400); }
  else run();
}
function openLightbox(photos, i, fromRect) {
  if (!photos || !photos.length) return;
  lbCaf(LB.raf); LB.raf = 0;
  if (LB.el && LB.el.id !== "lightbox") { LB.el.remove(); LB.el = null; }
  lightbox = { photos, i: clampN(i || 0, 0, photos.length - 1) };
  let el = document.getElementById("lightbox");
  if (!el) {
    el = document.createElement("div");
    el.id = "lightbox"; el.className = "lightbox";
    el.setAttribute("role", "dialog"); el.setAttribute("aria-modal", "true"); el.setAttribute("aria-label", "查看发票");
    el.innerHTML = `<div class="lb-track"></div>
      <div class="lb-bar"><span class="lb-count num"></span><span class="lb-acts">
        <a class="lb-btn lb-save" aria-label="保存图片" title="保存图片">${icon("download")}</a>
        <button type="button" class="lb-btn lb-close" aria-label="关闭" onclick="A.closeLightbox()">✕</button></span></div>
      <button type="button" class="lb-nav prev" aria-label="上一张" onclick="A.lbStep(-1)">‹</button>
      <button type="button" class="lb-nav next" aria-label="下一张" onclick="A.lbStep(1)">›</button>`;
    document.body.appendChild(el);
    LB.el = el;
    lbBindGestures(el);
    document.addEventListener("keydown", lbKey);
    document.documentElement.classList.add("lb-open");
    // 压一条历史，安卓返回键先关查看器
    try { history.pushState({ lb: 1 }, ""); LB.pushed = true; } catch (e) { LB.pushed = false; }
  }
  LB.el = el; LB.fade = 1;
  lbRenderSlides();
  if (fromRect) lbOpenFrom(fromRect);
  const closeBtn = el.querySelector(".lb-close"); if (closeBtn && closeBtn.focus) closeBtn.focus({ preventScroll: true });
}
// 关闭：立刻摘掉 id，画面再淡出或顺着下拉方向滑走
function closeLightboxNow(dir, vy, fromPop) {
  lbCaf(LB.raf); LB.raf = 0;   // 停掉翻页/缩放动画，免得它的收尾回调在关掉后还去动查看器
  const el = LB.el || document.getElementById("lightbox");
  lightbox = null;
  document.removeEventListener("keydown", lbKey);
  document.documentElement.classList.remove("lb-open");
  if (LB.pushed && !fromPop) { LB.pushed = false; LB.ignorePop = true; try { history.back(); } catch (e) { LB.ignorePop = false; } }
  LB.pushed = false;
  if (!el) return;
  el.id = ""; el.classList.add("lb-closing"); el.style.pointerEvents = "none";
  LB.el = el;
  const finish = () => { el.remove(); if (LB.el === el) LB.el = null; };
  if (reducedMotion() || !dir) { el.style.opacity = "0"; setTimeout(finish, 160); return; }
  LB.v.dy = vy || dir * 1200;
  lbAnimate({ dy: dir * lbSize().h, fade: 0 }, { response: 0.3 }, finish);
  setTimeout(finish, 600);
}
// 返回键：查看器自己压的那条历史由它消化，返回 true 表示不用再往下处理（页面返回栈不动）
function lbHandlePop() {
  if (LB.ignorePop) { LB.ignorePop = false; return true; }
  if (lightbox) { LB.pushed = false; closeLightboxNow(0, 0, true); return true; }
  return false;
}

/* ================= 弹窗 ================= */
function modal(opts) { modalState = opts; renderModal(); }
function closeModal() { modalState = null; renderModal(); }
function renderModal() {
  const mask = $("mask");
  if (!modalState) { mask.classList.remove("show"); mask.innerHTML = ""; mask.onclick = null; return; }
  const o = modalState;
  mask.innerHTML = `<div class="modal" role="dialog" aria-modal="true">
    <div class="m-title">${esc(o.title)}</div>
    ${o.body ? `<div class="m-body">${esc(o.body)}</div>` : ""}
    ${o.html ? `<div class="m-html">${o.html}</div>` : ""}
    ${o.input ? `<textarea class="in m-input" id="m-input" rows="2" maxlength="200" placeholder="${esc(o.placeholder || "")}"></textarea>` : ""}
    <div class="m-actions">
      <button class="btn ghost" onclick="A.modalCancel()">${esc(o.cancelText || "取消")}</button>
      ${o.noOk ? "" : `<button class="btn ${o.danger ? "danger" : ""}" id="m-ok" onclick="A.modalOk()">${esc(o.okText || "确定")}</button>`}
    </div></div>`;
  mask.onclick = e => { if (e.target === mask && !o.sticky) A.modalCancel(); };
  mask.classList.add("show");
  if (o.input && !isMobileDevice()) setTimeout(() => { const i = $("m-input"); if (i) i.focus(); }, 60);
}

/* ================= 表单小控件 ================= */
// 日期：原生 input[type=date] 透明地盖满按钮直接接收点击，界面上显示中文「2026年9月10日」
function dateFieldHtml(id, v) {
  return `<div class="datefield">
    <button type="button" class="in date-btn" id="${id}--label" tabindex="-1">${esc(fmtDateFull(v))}</button>
    <input type="date" id="${id}" class="date-native" value="${esc(v || "")}" max="${todayStr()}" autocomplete="off"
      onchange="A.syncDateLabel('${id}')" onclick="A.openDate(this)"></div>`;
}
function loadingHtml() { return `<div class="loading"><div class="spinner"></div></div>`; }
function emptyHtml(ic, title, sub) {
  return `<div class="empty"><div class="empty-ic">${icon(ic)}</div><div class="empty-title">${esc(title)}</div>${sub ? `<div class="empty-sub">${esc(sub)}</div>` : ""}</div>`;
}
function catBarHtml(items, total, cls) {
  if (!total) return "";
  return `<span class="${cls}">${items.map(x => `<i style="${catStyle(x.category)};width:${(x.amount / total * 100).toFixed(2)}%" title="${esc(x.category)} ${money(x.amount)}"></i>`).join("")}</span>`;
}

/* ================= 路由 ================= */
// 子页面进栈并 pushState：安卓返回键、iOS 边缘右滑都能回到上一页
function go(v, id) {
  const sub = TOP_VIEWS.indexOf(v) < 0;
  if (sub) {
    backStack.push({ v: route.v, id: route.id });
    try { history.pushState({ bx: backStack.length }, ""); } catch (e) { }
  } else {
    if (route.v === "form") dropForm();
    backStack = [];
  }
  setRoute(v, id);
}
function setRoute(v, id) {
  // 审批、统计只有审批人和管理员能进；普通员工连入口都没有，直接打地址也回首页
  if ((v === "stats" || v === "approve") && !state.canView) v = "home";
  route = { v, id: id || null };
  if (v === "claim" && (!state.claim || state.claim.id !== id)) state.claim = null;
  if (lightbox) closeLightboxNow(0, 0, false);
  render(); window.scrollTo(0, 0);
  loadView(v).then(render).catch(e => { render(); toast(errMsg(e, "加载失败")); });
}
function goBack() {
  if (history.state && history.state.bx) history.back();
  else popRoute();
}
function popRoute() {
  if (route.v === "form") dropForm();
  const prev = backStack.pop() || { v: "home" };
  setRoute(prev.v, prev.id);
}
window.addEventListener("popstate", () => {
  if (lbHandlePop() || !me()) return;
  // 开着弹窗时按返回键：只关掉它，不离开当前页
  if (modalState) {
    closeModal();
    if (TOP_VIEWS.indexOf(route.v) < 0) try { history.pushState({ bx: backStack.length }, ""); } catch (e) { }
    return;
  }
  if (TOP_VIEWS.indexOf(route.v) < 0) popRoute();
});

async function loadView(v) {
  if (v === "home") {
    state.mine = (await api("GET", "/claims/mine")).list;
  } else if (v === "approve") {
    const tab = state.approvals.tab;
    const r = await api("GET", "/claims/approvals?tab=" + tab);
    if (state.approvals.tab === tab) state.approvals.list = r.list;
  } else if (v === "stats") {
    const month = state.stats.month;
    const res = await Promise.all([api("GET", "/stats?month=" + month), api("GET", "/settlements")]);
    if (state.stats.month === month) { state.stats.data = res[0]; state.settlements = res[1].list; }
  } else if (v === "claim") {
    // 先记下要看的是哪张：请求回来时如果已经切到别的单了，就丢掉这个结果，免得显示张冠李戴
    const id = route.id;
    let c;
    try { c = (await api("GET", "/claims/" + id)).claim; }
    catch (e) { if (e && e.network) throw e; c = { id, missing: true }; }
    if (route.v === "claim" && route.id === id) state.claim = c;
  } else if (v === "form") {
    if (!state.form) state.form = newForm();
  } else if (v === "notifs") {
    state.notifs = (await api("GET", "/notifications")).list;
  } else if (v === "staffList") {
    state.staffList = await api("GET", "/staff");
  }
}

/* ================= 布局 ================= */
function title() {
  if (route.v === "form") return state.form && state.form.id ? "修改报销" : "记一笔";
  return { home: "我的报销", approve: "审批", stats: "月底统计", mine: "我的", claim: "报销详情", notifs: "通知", staffList: "员工管理" }[route.v] || APP_NAME;
}
function render() {
  const app = $("app");
  document.body.classList.toggle("authed", !!me() && !showWelcome);
  if (showWelcome) { app.innerHTML = vWelcome(); return; }
  if (!me()) { document.body.classList.remove("hide-tabbar"); app.innerHTML = vLogin(); return; }
  if (route.v === "form" && $("f-amount")) A.syncForm();     // 重绘前先把表单里正在填的内容收回 state
  const sub = TOP_VIEWS.indexOf(route.v) < 0;
  document.body.classList.toggle("hide-tabbar", sub);
  const views = { home: vHome, approve: vApprove, stats: vStats, mine: vMine, form: vForm, claim: vClaim, notifs: vNotifs, staffList: vStaffList };
  const rightSlot = route.v === "staffList"
    ? `<button class="icon-btn" onclick="A.addStaff()" aria-label="新增员工">${icon("plus")}</button>`
    : (route.v === "notifs" ? "" : bellHtml());
  app.innerHTML = `${sidebarHtml()}
    <header class="navbar"><div class="navbar-in">
      <div class="nav-slot">${sub ? `<button class="nav-btn" onclick="goBack()" aria-label="返回">${icon("back")}<span>返回</span></button>` : ""}</div>
      <div class="nav-mid"><h1 class="nav-title">${esc(title())}</h1></div>
      <div class="nav-slot right">${rightSlot}</div>
    </div></header>
    <main class="page page-${route.v}">${(views[route.v] || vHome)()}</main>
    ${sub ? "" : tabbarHtml()}`;
  afterRender();
}
function bellHtml() {
  const n = state.counts.unread;
  return `<button class="icon-btn nav-bell" onclick="go('notifs')" aria-label="通知">${icon("bell")}${n ? `<span class="badge">${cap99(n)}</span>` : ""}</button>`;
}
function tabbarHtml() {
  // 中间是凸起的「记一笔」，两边对称：审批人和管理员是 报销 审批 ＋ 统计 我的；普通员工只有 报销 ＋ 我的
  const tabs = state.canView
    ? [["home", "报销", "receipt"], ["approve", "审批", "approve"], ["stats", "统计", "stats"], ["mine", "我的", "mine"]]
    : [["home", "报销", "receipt"], ["mine", "我的", "mine"]];
  const html = tabs.map(t => {
    const v = t[0];
    const badge = v === "approve" && state.counts.toApprove ? `<span class="badge">${cap99(state.counts.toApprove)}</span>`
      : v === "mine" && state.counts.unread ? `<span class="dot"></span>` : "";
    return `<button class="tab ${route.v === v ? "on" : ""}" onclick="go('${v}')"><span class="ti">${icon(t[2])}${badge}</span><span>${t[1]}</span></button>`;
  });
  html.splice(tabs.length / 2, 0, `<button class="tab-add" onclick="A.newClaim()" aria-label="记一笔"><span>${icon("plus")}</span></button>`);
  return `<nav class="tabbar">${html.join("")}</nav>`;
}
// 电脑端左侧边栏（≥1024px 才显示，CSS 控制）
function sidebarHtml() {
  const m = me();
  const items = [["home", "我的报销", "receipt"]];
  if (state.canView) items.push(["approve", "审批", "approve"], ["stats", "月底统计", "stats"]);
  items.push(["notifs", "通知", "bell"], ["mine", "我的", "mine"]);
  const active = (TOP_VIEWS.indexOf(route.v) >= 0 || route.v === "notifs") ? route.v : ((backStack[0] || {}).v || "home");
  // 顶上的品牌区：公司 logo + 公司名称（管理员没填就只显示系统名）
  const brand = `<div class="dsb-brand"><div class="dsb-logo">${appLogo()}</div><div><div class="dsb-name">${APP_NAME}</div>${state.company.name ? `<div class="dsb-co">${esc(state.company.name)}</div>` : ""}</div></div>`;
  return `<nav class="dsidebar">
    ${brand}
    <button class="btn dsb-new" onclick="A.newClaim()">${icon("plus")}记一笔</button>
    <div class="dsb-nav">${items.map(t => {
      const n = t[0] === "approve" ? state.counts.toApprove : t[0] === "notifs" ? state.counts.unread : 0;
      return `<button class="dsb-item ${active === t[0] ? "on" : ""}" onclick="go('${t[0]}')"><span class="dsb-ic">${icon(t[2])}</span><span class="dsb-l">${t[1]}</span>${n ? `<span class="badge">${cap99(n)}</span>` : ""}</button>`;
    }).join("")}</div>
    <div class="dsb-foot"><span class="avatar sm">${esc(initials(m.name))}</span>
      <div class="dsb-foot-main"><div class="dsb-foot-name">${esc(m.name)}</div><div class="dsb-foot-role">${esc(m.roleLabel || "")}</div></div></div>
  </nav>`;
}
function afterRender() {
  const f = state.form;
  if (route.v === "form" && f && !f.focused && $("f-amount") && !isMobileDevice() && !f.id) { f.focused = true; $("f-amount").focus(); }
}

/* ================= 登录 / 欢迎 ================= */
function vLogin() {
  const installBtn = (isStandalone() || !isMobileDevice()) ? ""
    : `<button class="btn ghost block install-cta" onclick="A.install()">${icon("install")}安装到手机（像 App 一样用）</button>`;
  return `<div class="login-page"><div class="login-inner">
    <div class="login-brand"><div class="login-logo">${appLogo()}</div>
      ${state.company.name ? `<p class="login-company">${esc(state.company.name)}</p>` : ""}<h1 class="login-title">${esc(APP_NAME)}</h1></div>
    <div class="login-card">
      <label class="lg-field"><span>手机号</span>
        <input id="lg-phone" inputmode="tel" autocomplete="username" placeholder="请输入手机号"></label>
      <label class="lg-field"><span>密码</span>
        <input id="lg-pass" type="password" autocomplete="current-password" placeholder="请输入密码"
          onkeydown="if(event.key==='Enter')A.login()"></label>
    </div>
    <button class="btn block login-btn" id="lg-btn" onclick="A.login()">登 录</button>
    ${installBtn}
  </div></div>`;
}
function vWelcome() {
  return `<div class="login-page"><div class="login-inner"><div class="login-brand">
    <div class="login-logo">${appLogo()}</div>
    ${state.company.name ? `<p class="login-company">${esc(state.company.name)}</p>` : ""}<h1 class="login-title">${esc(APP_NAME)}</h1>
  </div></div></div>`;
}

/* ================= 我的报销（首页） ================= */
function tipHtml(ic, text, btn, js, closeJs) {
  return `<div class="tip"><span class="tip-ic">${icon(ic)}</span><span class="tip-main">${esc(text)}</span>
    <button class="act-btn" onclick="${js}">${esc(btn)}</button>
    <button class="tip-x" onclick="${closeJs}" aria-label="不再提示">✕</button></div>`;
}
function claimRowHtml(c, opts) {
  opts = opts || {};
  const st = STATUS[c.status] || ["", ""];
  const head = opts.showUser ? `${c.userName} · ${catText(c)}` : catText(c);
  const sub = [fmtDate(c.spentOn), c.reason || (opts.showUser ? "" : c.status === "pending" ? `等待${approverName()}审批` : c.approverName)].filter(Boolean).join(" · ");
  return `<button class="claim-row ${c.status}" onclick="A.openClaim('${c.id}')">
    <span class="cat-ic" style="${catStyle(c.category)}">${icon(catOf(c.category).ic)}</span>
    <span class="cr-main"><span class="cr-title"><span class="cr-title-t">${esc(head)}</span>${c.files.length ? `<span class="cr-att">${icon("image")}${c.files.length}</span>` : ""}</span>
      <span class="cr-sub">${esc(sub)}</span></span>
    <span class="cr-right">${moneyHtml(c.amount)}${opts.noStatus ? "" : `<span class="tag ${st[1]}">${st[0]}</span>`}</span>
  </button>`;
}
function groupByMonth(list) {
  const out = [];
  list.forEach(c => {
    const m = c.spentOn.slice(0, 7);
    if (!out.length || out[out.length - 1].month !== m) out.push({ month: m, items: [] });
    out[out.length - 1].items.push(c);
  });
  return out;
}
function vHome() {
  const list = state.mine;
  if (!list) return loadingHtml();
  const month = monthStr();
  const inMonth = list.filter(c => c.spentOn.slice(0, 7) === month && c.status !== "rejected");
  const apprM = sumOf(inMonth.filter(c => c.status === "approved"));
  const pendM = sumOf(inMonth.filter(c => c.status === "pending"));
  const setM = sumOf(inMonth.filter(c => c.status === "settled"));
  const waiting = sumOf(list.filter(c => c.status === "approved"));   // 已通过、还没报销 = 等着到账的钱
  const counts = { all: list.length, pending: 0, approved: 0, settled: 0, rejected: 0 };
  list.forEach(c => { counts[c.status]++; });
  const f = state.mineFilter;
  const shown = f === "all" ? list : list.filter(c => c.status === f);
  const hero = `<section class="hero">
    <div class="hero-label">本月报销 · ${+month.slice(5)}月</div>
    ${moneyHtml(apprM + pendM + setM, "xl")}
    <div class="hero-sub">${setM ? `<span>已报销 <b>${money(setM)}</b></span>` : ""}<span>已通过 <b>${money(apprM)}</b></span><span>待审批 <b>${money(pendM)}</b></span></div>
    <div class="hero-foot"><span class="hero-note">${waiting ? `待到账 <b>${money(waiting)}</b>` : "审批通过后，月底统一报销"}</span>
      <button class="hero-btn" onclick="A.newClaim()">${icon("plus")}记一笔</button></div>
  </section>`;
  if (!list.length) return hero + emptyHtml("receipt", "还没有报销记录");
  const seg = `<div class="seg">${[["all", "全部"], ["pending", "待审批"], ["approved", "已通过"], ["settled", "已报销"], ["rejected", "已驳回"]].map(t =>
    `<button class="${f === t[0] ? "on" : ""}" onclick="A.mineFilter('${t[0]}')">${t[1]}${counts[t[0]] ? ` <span class="seg-n">${counts[t[0]]}</span>` : ""}</button>`).join("")}</div>`;
  const body = shown.length ? groupByMonth(shown).map(g => `<section class="group">
      <div class="group-title">${fmtMonth(g.month)}<span class="right">${money(sumOf(g.items.filter(c => c.status !== "rejected")))}</span></div>
      <div class="card">${g.items.map(c => claimRowHtml(c)).join("")}</div></section>`).join("")
    : emptyHtml("receipt", "没有" + ({ pending: "待审批", approved: "已通过", settled: "已报销", rejected: "被驳回" }[f] || "") + "的报销");
  return hero + seg + body;
}

/* ================= 记一笔 / 修改 ================= */
// 审批人由管理员任命（最多两个，任意一个批），提交时不用选
function newForm() {
  return { id: null, category: "", categoryNote: "", amount: "", spentOn: todayStr(), reason: "", files: [] };
}
function vForm() {
  const f = state.form;
  if (!f) return loadingHtml();
  const n = f.files.length + photoPending.length;
  return `<div class="form-wrap">
    <section class="card amount-card">
      <label class="amount-label" for="f-amount">金额（元）</label>
      <div class="amount-box"><span class="amount-cur">¥</span>
        <input id="f-amount" class="amount-in" inputmode="decimal" placeholder="0.00" autocomplete="off" value="${esc(f.amount)}" oninput="A.amountInput(this)"></div>
      <div class="cat-chips" id="f-cats" role="radiogroup" aria-label="类别">${CATEGORIES.map(x =>
        `<button type="button" class="cat-chip ${f.category === x.k ? "on" : ""}" data-k="${x.k}" style="${catStyle(x.k)}" onclick="A.pickCat('${x.k}')">${icon(x.ic)}<span>${x.k}</span></button>`).join("")}</div>
      ${f.category === "其他" ? `<label class="field cat-note"><span>具体是什么费用（必填）</span>
        <input class="in" id="f-note" maxlength="30" autocomplete="off" placeholder="例如：打印资料、停车费" value="${esc(f.categoryNote)}"></label>` : ""}
    </section>
    <section class="group"><div class="card">
      <div class="field"><span>发生日期</span>${dateFieldHtml("f-date", f.spentOn)}</div>
      <label class="field"><span>事由 / 描述</span>
        <textarea class="in" id="f-reason" rows="2" maxlength="500" placeholder="例如：去客户公司送资料；部门聚餐 5 人">${esc(f.reason)}</textarea></label>
    </div></section>
    <section class="group"><div class="group-title">发票<span class="right" id="f-count">${n ? n + " 个文件" : "PDF 优先"}</span></div>
      <div class="card card-pad drop-zone" data-drop>
        <div class="photos-grid" id="f-photos">${pickerInner()}</div>
      </div></section>
    <div class="submit-bar"><div class="submit-bar-in">
      <button class="btn" id="f-submit" onclick="A.submitForm()">${submitLabel()}</button>
    </div></div>
  </div>`;
}
function submitLabel() {
  const f = state.form;
  const ok = f && /^\d+(\.\d{1,2})?$/.test(f.amount) && Number(f.amount) > 0;
  return (f && f.id ? "保存并重新提交" : "提交报销") + (ok ? " · " + money(Math.round(Number(f.amount) * 100)) : "");
}
// 离开表单时丢掉没传完的上传和本地预览（已传上去没提交的，服务端一天后自己清）
function dropForm() {
  resetPhotoPending();
  const f = state.form;
  if (f) f.files.forEach(x => { if (x.local) URL.revokeObjectURL(x.url); });
  state.form = null;
}

/* ================= 报销详情 ================= */
function claimActionsHtml(c) {
  const b = [];
  if (c.can.delete) b.push(`<button class="btn ghost danger icon-only" aria-label="删除" onclick="A.deleteClaim('${c.id}')">${icon("trash")}</button>`);
  if (c.can.edit) b.push(`<button class="btn ghost" onclick="A.editClaim()">${icon("edit")}${c.status === "rejected" ? "修改后重新提交" : "修改"}</button>`);
  if (c.can.decide) {
    if (c.status === "pending") b.push(`<button class="btn ghost danger" onclick="A.reject('${c.id}')">驳回</button>`, `<button class="btn" onclick="A.approve('${c.id}')">${icon("check")}通过</button>`);
    else if (c.status === "approved" && c.userId !== me().id) b.push(`<button class="btn ghost danger" onclick="A.reject('${c.id}')">改为驳回</button>`);
    else if (c.status === "rejected") b.push(`<button class="btn ghost" onclick="A.approve('${c.id}')">改为通过</button>`);
  }
  return b.length ? `<div class="submit-bar"><div class="submit-bar-in">${b.join("")}</div></div>` : "";
}
function vClaim() {
  const c = state.claim;
  if (!c) return loadingHtml();
  if (c.missing) return emptyHtml("receipt", "这张报销单不存在", "可能已经报销结清，或者被删除了");
  const st = STATUS[c.status];
  const kv = (k, v) => `<div class="kv"><span class="k">${k}</span><span class="v">${v}</span></div>`;
  return `<div class="detail">
    <section class="card detail-head">
      <div class="dh-top"><span class="cat-ic lg" style="${catStyle(c.category)}">${icon(catOf(c.category).ic)}</span>
        <div><div class="dh-cat">${esc(catText(c))}</div><div class="dh-sub">${esc(c.userName)} · ${fmtDateFull(c.spentOn)}</div></div>
        <span class="tag ${st[1]}">${st[0]}</span></div>
      <div class="dh-amount">${moneyHtml(c.amount, "xl")}</div>
      ${c.reason ? `<div class="dh-reason">${esc(c.reason)}</div>` : `<div class="dh-reason muted">没有填写事由</div>`}
      ${c.status === "rejected" ? `<div class="note bad">${esc(c.approverName)} 驳回了${c.rejectReason ? "：" + esc(c.rejectReason) : ""}</div>` : ""}
      ${c.status === "approved" ? `<div class="note ok">${esc(c.approverName)} 已通过，等月底统一报销</div>` : ""}
      ${c.status === "settled" ? `<div class="note info">已报销${c.settledAt ? "（" + fmtStamp(c.settledAt) + "）" : ""}</div>` : ""}
    </section>
    <section class="group"><div class="group-title">发票<span class="right">${c.files.length} 个文件</span></div>
      <div class="card card-pad">${c.files.length ? `<div class="photos-grid lg">${photoThumbs(c.files)}</div>` : `<span class="muted">没有附发票</span>`}</div></section>
    <section class="group"><div class="card">
      ${kv("报销人", esc(c.userName))}${kv("审批人", c.approverName ? esc(c.approverName) : esc("等待" + approverName() + "审批"))}${kv("发生日期", fmtDateFull(c.spentOn))}
      ${kv("提交时间", fmtStamp(c.createdAt))}${c.decidedAt ? kv(c.status === "rejected" ? "驳回时间" : "审批时间", fmtStamp(c.decidedAt)) : ""}
    </div></section>
    ${claimActionsHtml(c)}
  </div>`;
}

/* ================= 审批 ================= */
function apCardHtml(c) {
  const st = STATUS[c.status];
  const acts = c.status === "pending"
    ? (state.canAct ? `<div class="ap-acts"><button class="btn ghost danger" onclick="A.reject('${c.id}')">驳回</button><button class="btn" onclick="A.approve('${c.id}')">${icon("check")}通过</button></div>` : "")
    : `<div class="ap-status"><span class="tag ${st[1]}">${st[0]}</span><span>${fmtTime(c.decidedAt)}${c.rejectReason ? " · " + esc(c.rejectReason) : ""}</span>
        ${c.approverName ? `<span class="ap-approver">审批人 ${esc(c.approverName)}</span>` : ""}</div>`;
  return `<article class="card ap-card">
    <div class="ap-head" onclick="A.openClaim('${c.id}')"><span class="avatar sm">${esc(initials(c.userName))}</span>
      <div class="ap-who"><div class="ap-name">${esc(c.userName)}</div><div class="ap-time">${fmtTime(c.createdAt)}提交</div></div>
      ${moneyHtml(c.amount, "lg")}</div>
    <div class="ap-body" onclick="A.openClaim('${c.id}')">
      <div class="ap-meta"><span class="cat-pill" style="${catStyle(c.category)}">${icon(catOf(c.category).ic)}${esc(catText(c))}</span><span class="ap-date">${fmtDate(c.spentOn)}</span></div>
      ${c.reason ? `<div class="ap-reason">${esc(c.reason)}</div>` : ""}</div>
    ${c.files.length ? `<div class="photos-grid sm">${photoThumbs(c.files)}</div>` : `<div class="ap-nofile">未附发票</div>`}
    ${acts}
  </article>`;
}
function vApprove() {
  const a = state.approvals;
  const seg = `<div class="seg">
    <button class="${a.tab === "pending" ? "on" : ""}" onclick="A.apTab('pending')">待审批${state.counts.toApprove ? ` <span class="seg-n">${state.counts.toApprove}</span>` : ""}</button>
    <button class="${a.tab === "done" ? "on" : ""}" onclick="A.apTab('done')">已处理</button></div>`;
  // 管理员看得到所有单子和发票，但通过/驳回的按钮只有审批人才有（不另外写提示，按钮没有就是没权限）
  if (!a.list) return seg + loadingHtml();
  if (!a.list.length) {
    return seg + (a.tab === "pending" ? emptyHtml("approve", "没有待审批的报销") : emptyHtml("approve", "还没有处理过的报销"));
  }
  const top = a.tab === "pending" ? `<div class="bar-top"><span>${a.list.length} 笔 · 合计 <b>${money(sumOf(a.list))}</b></span>
    ${a.list.length > 1 && state.canAct ? `<button class="act-btn" onclick="A.approveAll()">${icon("check")}全部通过</button>` : ""}</div>` : "";
  return seg + top + `<div class="ap-list">${a.list.map(apCardHtml).join("")}</div>`;
}

/* ================= 月底统计 ================= */
function personHtml(p) {
  const open = !!state.stats.open[p.userId];
  const top = p.cats.slice(0, 3).map(x => `${x.category} ${money(x.amount)}`).join("、") + (p.cats.length > 3 ? " 等" : "");
  const rows = p.claims.map(c => `<tr>
      <td>${fmtDateFull(c.spentOn)}</td>
      <td><span class="cat-pill" style="${catStyle(c.category)}">${icon(catOf(c.category).ic)}${esc(catText(c))}</span></td>
      <td class="reason" onclick="A.openClaim('${c.id}')">${esc(c.reason || "—")}</td>
      <td>${esc(c.approverName)}</td>
      <td class="r">${money(c.amount)}</td>
      <td>${c.files.length ? `<div class="photos-grid xs">${photoThumbs(c.files)}</div>` : `<span class="muted">—</span>`}</td></tr>`).join("");
  return `<div class="person ${open ? "open" : ""}">
    <button class="person-row" data-uid="${esc(p.userId)}" onclick="A.togglePerson(this.getAttribute('data-uid'))" aria-expanded="${open}">
      <span class="avatar sm">${esc(initials(p.userName))}</span>
      <span class="p-main"><span class="p-name">${esc(p.userName)}<span class="p-count">${p.count} 笔</span></span>
        <span class="p-sub">${esc(top)}</span>${catBarHtml(p.cats, p.amount, "minibar")}</span>
      <span class="p-amt">${moneyHtml(p.amount)}</span><span class="chev">${icon("chev")}</span>
    </button>
    ${open ? `<div class="p-detail">
      <div class="only-mobile p-lines">${p.claims.map(c => claimRowHtml(c, { noStatus: true })).join("")}</div>
      <div class="only-desk tbl-wrap"><table class="tbl">
        <thead><tr><th>日期</th><th>类别</th><th>描述</th><th>审批人</th><th class="r">金额</th><th>发票</th></tr></thead>
        <tbody>${rows}<tr class="sum"><td colspan="4">汇总</td><td class="r">${money(p.amount)}</td><td></td></tr></tbody>
      </table></div>
      <div class="p-acts"><span class="p-total">小计 <b>${money(p.amount)}</b></span>
        ${state.canAct ? `<button class="btn mini" data-uid="${esc(p.userId)}" onclick="A.settle(this.getAttribute('data-uid'))">${icon("check")}${esc(p.userName)} 已报销</button>` : ""}</div>
    </div>` : ""}
  </div>`;
}
function vStats() {
  const s = state.stats, d = s.data;
  if (!d) return loadingHtml();
  const months = d.months.slice();
  if (s.month && months.indexOf(s.month) < 0) months.unshift(s.month);
  const chips = `<div class="month-chips">${[["", "全部待报销"]].concat(months.map(m => [m, fmtMonth(m)])).map(t =>
    `<button class="m-chip ${s.month === t[0] ? "on" : ""}" onclick="A.statsMonth('${t[0]}')">${t[1]}</button>`).join("")}</div>`;
  const legend = `<div class="legend">${d.byCategory.map(x => `<span style="${catStyle(x.category)}"><i></i>${esc(x.category)} <b>${money(x.amount)}</b></span>`).join("")}</div>`;
  const card = `<section class="card stat-card">
    <div class="stat-label">${s.month ? fmtMonth(s.month) : "全部"} · 待报销合计</div>
    ${moneyHtml(d.total, "xl")}
    <div class="stat-sub">${d.count} 笔 · ${d.people.length} 人${d.scope === "mine" ? " · 只含你审批通过的" : ""}</div>
    ${d.count ? catBarHtml(d.byCategory, d.total, "catbar") + legend : ""}
    ${d.pending.count ? `<div class="note warn">另有 ${d.pending.count} 笔待审批（${money(d.pending.amount)}）还没算进来</div>` : ""}
    ${d.count ? `<div class="stat-acts">${state.canAct ? `<button class="btn" onclick="A.settle('')">${icon("check")}全部已报销</button>` : ""}
      <button class="btn ghost" onclick="A.exportStats()">${icon("download")}导出明细</button>
      <button class="btn ghost" onclick="A.exportFiles()">${icon("file")}下载发票原件</button></div>` : ""}
  </section>`;
  const people = d.people.length
    ? `<section class="group"><div class="group-title">按报销人<span class="right">点开看明细</span></div>
        <div class="card">${d.people.map(personHtml).join("")}</div></section>`
    : emptyHtml("stats", "没有待报销的单子");
  return chips + card + people + settlementsHtml();
}
function settlementsHtml() {
  const l = state.settlements || [];
  if (!l.length) return "";
  return `<section class="group"><div class="group-title">结清记录</div><div class="card">${l.map(x => `<div class="row-item">
    <div class="row-main"><div class="row-label">${esc(x.payees)}</div>
      <div class="row-sub">${fmtStamp(x.createdAt)} · ${x.count} 笔 · ${esc(x.by)} 确认${x.kept ? ` · 还保留着 ${x.kept} 笔记录` : ""}</div></div>
    <div class="row-value num">${money(x.amount)}</div>
    ${state.canAct ? `<button class="icon-btn row-del" aria-label="删除这条结清记录" onclick="A.deleteSettlement('${x.id}')">${icon("trash")}</button>` : ""}</div>`).join("")}</div></section>`;
}
function fileNameFromDisposition(h) {
  const m = /filename\*=UTF-8''([^;]+)/i.exec(h || "");
  try { return m ? decodeURIComponent(m[1]) : ""; } catch (e) { return ""; }
}
// 保存导出文件：手机上优先走系统分享（存到「文件」/发微信），电脑上直接下载
async function saveBlob(blob, name) {
  if (isMobileDevice() && navigator.canShare && typeof File === "function") {
    try {
      const file = new File([blob], name, { type: blob.type || "application/octet-stream" });
      if (navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: name }); return true; }
    } catch (e) {
      if (e && e.name === "AbortError") return false;     // 用户自己取消了分享面板
    }
  }
  try {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = name; a.rel = "noopener";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 120000);
    return true;
  } catch (e) { return false; }
}

/* ================= 通知 / 我的 ================= */
function vNotifs() {
  const l = state.notifs;
  if (!l) return loadingHtml();
  if (!l.length) return emptyHtml("bell", "暂无通知");
  const unread = l.filter(n => !n.read).length;
  return `${unread ? `<div class="bar-top"><span>${unread} 条未读</span><button class="act-btn" onclick="A.readAll()">全部已读</button></div>` : ""}
    <div class="card">${l.map(n => `<button class="notif ${n.read ? "" : "unread"}" onclick="A.openNotif('${n.id}','${n.claimId || ""}')">
      <span class="notif-dot"></span><span class="notif-main"><span class="notif-text">${esc(n.text)}</span><span class="notif-time">${fmtTime(n.createdAt)}</span></span>
      ${n.claimId ? `<span class="chev">${icon("chev")}</span>` : ""}</button>`).join("")}</div>`;
}
function vMine() {
  const m = me();
  const row = (ic, color, label, sub, right, js) => `<${js ? `button class="row-item tap" onclick="${js}"` : `div class="row-item"`}>
    <span class="row-ic" style="background:${color}">${icon(ic)}</span>
    <div class="row-main"><div class="row-label">${label}</div>${sub ? `<div class="row-sub">${sub}</div>` : ""}</div>${right}</${js ? "button" : "div"}>`;
  const unread = state.counts.unread;
  return `<section class="card profile"><span class="avatar lg">${esc(initials(m.name))}</span>
      <div><div class="pf-name">${esc(m.name)}</div><div class="pf-sub">${esc(m.roleLabel || "")}${m.roleLabel ? " · " : ""}${esc(m.phone)}</div></div></section>
    <section class="group"><div class="card">
      ${row("bell", "#2F6FEB", "通知", "", `${unread ? `<span class="badge">${cap99(unread)}</span>` : ""}<span class="chev">${icon("chev")}</span>`, "go('notifs')")}
      ${isStandalone() ? "" : row("install", "#34C759", isMobileDevice() ? "安装到手机" : "安装到电脑", "像 App 一样从桌面打开", `<span class="chev">${icon("chev")}</span>`, "A.install()")}
    </div></section>
    ${m.isAdmin ? `<section class="group"><div class="group-title">管理</div><div class="card">
      ${row("approve", "#2F6FEB", "审批人",
        state.approvers.length ? "最多两个，任意一个批了就算" : "还没任命，暂时由管理员审批",
        `<span class="row-value">${esc(state.approvers.length ? state.approvers.map(a => a.name).join("、") : "未任命")}</span><span class="chev">${icon("chev")}</span>`,
        "A.pickApprovers()")}
      ${row("staff", "#5E5CE6", "员工管理", "加人、发微信绑定码", `<span class="chev">${icon("chev")}</span>`, "go('staffList')")}
      ${row("building", "#64748B", "公司名称和 logo", "", `<span class="row-value">${esc(state.company.name || "未填写")}</span><span class="chev">${icon("chev")}</span>`, "A.editCompany()")}
    </div></section>` : ""}
    <section class="group"><div class="group-title">账号</div><div class="card">
      ${row("gear", "#8E8E93", "修改密码", "", `<span class="chev">${icon("chev")}</span>`, "A.changePassword()")}
    </div></section>
    <section class="group"><div class="card"><button class="row-item tap danger-row" onclick="A.logout()"><div class="row-main"><div class="row-label">退出登录</div></div></button></div></section>`;
}
/* ================= 员工管理（管理员） ================= */
// 每行：姓名、角色、手机号、微信绑没绑；点一下弹出操作（编辑 / 发绑定码 / 解绑 / 删除）
function vStaffList() {
  const d = state.staffList;
  if (!d) return loadingHtml();
  if (!d.list.length) return emptyHtml("staff", "还没有员工", "点右上角「+」加第一个");
  const tip = `<div class="note info staff-tip">员工第一次打开小程序时，填手机号和你发给他的 6 位绑定码就能绑定微信，以后打开自动登录。</div>`;
  return tip + `<div class="card">${d.list.map(u => {
    const wx = u.wxBound ? `<span class="tag ok">已绑定微信</span>`
      : u.bindCodeExp ? `<span class="tag warn">绑定码已发，${fmtDate(ymdOf(u.bindCodeExp))}前有效</span>` : `<span class="tag done">未绑定微信</span>`;
    return `<button class="row-item tap" onclick="A.staffMenu('${u.id}')">
      <span class="row-ic" style="background:${u.role === "employee" ? "#5E5CE6" : "#2F6FEB"}">${icon("staff")}</span>
      <div class="row-main"><div class="row-label">${esc(u.name)}${u.role !== "employee" ? `<span class="role-pill">${esc(u.roleLabel)}</span>` : ""}</div>
        <div class="row-sub">${esc(u.phone)}</div></div>${wx}<span class="chev">${icon("chev")}</span></button>`;
  }).join("")}</div>`;
}
function ymdOf(ms) { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
// 绑定码只在生成时显示这一次：大号显示 + 复制按钮，提示怎么发给员工
function showBindCode(name, code, exp) {
  modal({
    title: `${name} 的微信绑定码`, okText: "复制", cancelText: "关闭",
    html: `<div class="bind-code num">${esc(code.slice(0, 3))} ${esc(code.slice(3))}</div>
      <div class="m-body">${fmtDateFull(ymdOf(exp))}前有效，只能用一次。把这个码发给 ${esc(name)}，
        让他打开小程序，填手机号和这个码就绑定好了。<br>这个码只显示这一次，忘了就重新生成。</div>`,
    onOk: async () => {
      try { await navigator.clipboard.writeText(code); toast("已复制"); } catch (e) { toast("复制不了，请手动记下"); }
      return false;
    }
  });
}

/* ================= 轮询角标 ================= */
function applyMe(r) {
  state.me = r.user; state.counts = r.counts;
  state.canView = !!r.canView; state.canAct = !!r.canAct; state.approvers = r.approvers || [];
  if (r.company) state.company = r.company;
}
async function refreshCounts() {
  if (!state.token || document.hidden) return;
  try {
    const r = await api("GET", "/me");
    const changed = r.counts.toApprove !== state.counts.toApprove || r.counts.unread !== state.counts.unread
      || !!r.canView !== state.canView || !!r.canAct !== state.canAct
      || JSON.stringify(r.approvers) !== JSON.stringify(state.approvers)
      || JSON.stringify(r.company) !== JSON.stringify(state.company);
    applyMe(r);
    if (!changed || modalState) return;
    if (route.v === "approve" && state.approvals.tab === "pending") await loadView("approve").catch(() => { });
    if (route.v !== "form") render();           // 正在填表时不重绘，免得打断输入
  } catch (e) { }
}
function startPoll() { if (!pollTimer) pollTimer = setInterval(refreshCounts, 20000); }
function stopPoll() { clearInterval(pollTimer); pollTimer = null; }
document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshCounts(); });

/* ================= 事件处理 ================= */
const A = {
  /* ---- 登录 ---- */
  async login() {
    const phone = ($("lg-phone") || {}).value || "", pass = ($("lg-pass") || {}).value || "";
    if (!phone.trim() || !pass) return toast("请填写手机号和密码");
    const btn = $("lg-btn"); if (btn) btn.disabled = true;
    try {
      const r = await api("POST", "/login", { phone: phone.trim(), password: pass });
      state.token = r.token; lsSet(TOKEN_KEY, r.token);
      showWelcome = true; render();
      const res = await Promise.all([api("GET", "/me"), sleep(700)]);
      applyMe(res[0]);
      showWelcome = false; startPoll();
      go("home");
    } catch (e) {
      showWelcome = false; render();
      toast(errMsg(e, "登录失败"));
    }
  },
  logout() {
    modal({ title: "退出登录？", body: "下次需要重新输入手机号和密码。", danger: true, okText: "退出", onOk: () => A.forceLogout() });
  },
  forceLogout() {
    stopPoll(); dropForm();
    state.token = null; state.me = null;
    state.mine = state.approvers = state.notifs = state.claim = state.settlements = null;
    state.approvals = { tab: "pending", list: null };
    state.stats = { month: "", data: null, open: {} };
    state.counts = { toApprove: 0, unread: 0 }; state.canView = false; state.canAct = false; state.approvers = []; state.lastExport = null;
    state.staffList = null;
    lsSet(TOKEN_KEY, null);
    backStack = []; route = { v: "home", id: null };
    closeModal(); if (lightbox) closeLightboxNow(0, 0, false);
    render();
  },

  /* ---- 首页 ---- */
  mineFilter(k) { state.mineFilter = k; render(); },
  // 在已经加载过的各个列表里找这张单（详情页秒开；审批/报销时取它的版本号）
  findClaim(id) {
    const pools = [state.claim ? [state.claim] : null, state.mine, state.approvals.list]
      .concat(state.stats.data ? state.stats.data.people.map(p => p.claims) : []);
    for (const l of pools) {
      if (!l) continue;
      const hit = l.find(c => c && c.id === id && !c.missing);
      if (hit) return hit;
    }
    return null;
  },
  openClaim(id) {
    state.claim = A.findClaim(id);
    go("claim", id);
  },

  /* ---- 记一笔 ---- */
  newClaim() {
    if (route.v === "form") {
      if (state.form && !state.form.id) return;
      // 正在修改别的单时点「记一笔」：原地换成新表单，不再多压一层返回栈
      dropForm(); setRoute("form"); return;
    }
    dropForm();
    go("form");
  },
  editClaim() {
    const c = state.claim; if (!c) return;
    dropForm();
    state.form = {
      id: c.id, category: c.category, categoryNote: c.categoryNote || "", amount: (c.amount / 100).toFixed(2).replace(/\.00$/, ""),
      spentOn: c.spentOn, reason: c.reason, files: c.files.map(x => ({ id: x.id, name: x.name, type: x.type, url: x.url }))
    };
    go("form", c.id);
  },
  syncForm() {
    const f = state.form; if (!f) return;
    if ($("f-amount")) f.amount = $("f-amount").value.trim();
    if ($("f-date")) f.spentOn = $("f-date").value;
    if ($("f-reason")) f.reason = $("f-reason").value;
    if ($("f-note")) f.categoryNote = $("f-note").value.trim();
  },
  amountInput(el) {
    // 只留数字和一个小数点、最多两位小数。全角数字转半角；中文句号、全角点、逗号都当小数点
    let v = el.value.replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
      .replace(/[。．，,]/g, ".").replace(/[^\d.]/g, "");
    const i = v.indexOf(".");
    if (i >= 0) v = v.slice(0, i + 1) + v.slice(i + 1).replace(/\./g, "").slice(0, 2);
    if (v.charAt(0) === ".") v = "0" + v;
    v = v.replace(/^0+(\d)/, "$1").slice(0, 12);
    if (v !== el.value) el.value = v;
    if (state.form) { state.form.amount = v; const b = $("f-submit"); if (b && !b.disabled) b.textContent = submitLabel(); }
  },
  pickCat(k) {
    if (!state.form) return;
    const was = state.form.category;
    state.form.category = k;
    // 切到 / 切出「其他」要多出 / 收起说明框，整页重画（render 会先把正在填的内容收回 state）
    if ((was === "其他") !== (k === "其他")) { render(); if (k === "其他" && $("f-note")) $("f-note").focus(); return; }
    document.querySelectorAll("#f-cats .cat-chip").forEach(b => b.classList.toggle("on", b.getAttribute("data-k") === k));
  },
  syncDateLabel(id) {
    const el = $(id), lab = $(id + "--label"); if (!el || !lab) return;
    lab.textContent = fmtDateFull(el.value);
    if (state.form && id === "f-date") state.form.spentOn = el.value;
  },
  openDate(el) { try { if (el.showPicker) el.showPicker(); } catch (e) { } },
  /* ---- 发票：选完就逐张上传 ---- */
  addDraftPhotos(input) {
    const files = Array.prototype.slice.call(input.files || []);
    input.value = "";
    A.queuePhotos(files);
  },
  queuePhotos(files) {
    const f = state.form; if (!f || f.submitting || !files.length) return;   // 提交中改了也存不进去，干脆不让动
    const ok = files.filter(x => isPdf(x) || looksLikeImage(x));
    const room = Math.max(0, MAX_FILES - f.files.length - photoPending.length);
    if (ok.length < files.length) toast("只支持 PDF 和图片，其他文件已跳过");
    else if (ok.length > room) toast(`一张报销单最多 ${MAX_FILES} 个文件，多出的 ${ok.length - room} 个没有添加`);
    ok.slice(0, room).forEach(file => {
      const it = { id: ++photoSeq, status: "wait", pct: 0, file, name: file.name || "" };
      photoPending.push(it); processPhoto(it);
    });
    repaintPicker();
  },
  retryPhoto(id) {
    if (state.form && state.form.submitting) return;
    const it = photoPending.find(x => x.id === id);
    if (!it || it.status !== "err") return;
    it.status = "wait"; it.err = ""; processPhoto(it);
  },
  cancelPhoto(id) {
    if (state.form && state.form.submitting) return;
    const k = photoPending.findIndex(x => x.id === id);
    if (k < 0) return;
    const it = photoPending[k]; it.removed = true;
    if (it.xhr) it.xhr.abort();
    if (it.preview) URL.revokeObjectURL(it.preview);
    photoPending.splice(k, 1);
    flushPending();  // 前面卡住的删掉后，后面传完的可以落位
  },
  removeDraftPhoto(i) {
    const f = state.form; if (!f || f.submitting) return;
    const x = f.files.splice(i, 1)[0];
    if (x && x.local) URL.revokeObjectURL(x.url);
    repaintPicker();
  },
  async submitForm() {
    const f = state.form;
    if (!f || f.submitting) return;          // 上传途中再按 Ctrl+Enter / 连点，不能提交出两张一样的单
    A.syncForm();
    const amountEl = $("f-amount");
    if (!/^\d+(\.\d{1,2})?$/.test(f.amount) || Number(f.amount) <= 0) { toast("请填写金额"); if (amountEl) amountEl.focus(); return; }
    if (!f.category) return toast("请选择类别");
    if (f.category === "其他" && !f.categoryNote) { toast("选了「其他」，请写明是什么费用"); if ($("f-note")) $("f-note").focus(); return; }
    if (!f.spentOn) return toast("请选择日期");
    const busy = photosBusyMsg(); if (busy) return toast(busy);
    const btn = $("f-submit");
    const grid = $("f-photos");
    f.submitting = true;
    if (grid) grid.classList.add("locked");
    if (btn) { btn.disabled = true; btn.textContent = "提交中…"; }
    try {
      const body = { category: f.category, categoryNote: f.category === "其他" ? f.categoryNote : "", amount: f.amount, spentOn: f.spentOn, reason: f.reason || "", files: f.files.map(x => x.id) };
      const r = await api(f.id ? "PUT" : "POST", f.id ? "/claims/" + f.id : "/claims", body);
      toast(r.claim.status === "approved" ? "已记录（直接通过）" : `已提交，等待${approverName()}审批`);
      if (f.id) state.claim = r.claim;
      goBack();
    } catch (e) {
      f.submitting = false;
      if (grid) grid.classList.remove("locked");
      if (btn) { btn.disabled = false; btn.textContent = submitLabel(); }
      toast(errMsg(e, "提交失败"));
    }
  },
  /* ---- 任命审批人（管理员）：最多两个，任意一个批了就算 ---- */
  async pickApprovers() {
    let d;
    try { d = await api("GET", "/approvers"); }
    catch (e) { toast(errMsg(e, "打不开名单")); return; }
    const cur = d.approvers.map(a => a.id);
    const list = d.staff.map(u => `<label class="pick"><input type="checkbox" name="bx-ap" value="${esc(u.id)}"${cur.indexOf(u.id) >= 0 ? " checked" : ""}
        onchange="A.limitApprovers(this, ${d.max})">
      <span class="pick-main"><span class="pick-name">${esc(u.name)}</span><span class="pick-sub">${esc(u.roleLabel)}</span></span></label>`).join("");
    modal({
      title: "谁负责审批报销？", okText: "保存",
      html: `<div class="m-body">最多选 ${d.max} 个，可以只选一个。员工提交后两个人都会收到通知，<b>任意一个</b>通过或驳回就算数；
        审批人自己的报销交给另一个人批。一个都不选 = 由管理员审批。</div><div class="pick-list">${list}</div>`,
      onOk: async () => {
        const ids = Array.prototype.map.call(document.querySelectorAll('input[name="bx-ap"]:checked'), el => el.value);
        const r = await api("PUT", "/approvers", { userIds: ids });
        toast(r.approvers.length ? "审批人：" + r.approvers.map(a => a.name).join("、") : "已取消任命，由管理员审批");
        await refreshCounts();
        render();
      }
    });
  },
  limitApprovers(el, max) {
    if (el.checked && document.querySelectorAll('input[name="bx-ap"]:checked').length > max) { el.checked = false; toast(`最多 ${max} 个审批人`); }
  },
  /* ---- 公司名称和 logo（管理员） ---- */
  editCompany() {
    const c = state.company;
    modal({
      title: "公司名称和 logo", okText: "保存",
      html: `<div class="card">
          <label class="field"><span>公司名称（显示在登录页、侧边栏和小程序顶部，可以不填）</span>
            <input class="in" id="co-name" maxlength="40" autocomplete="off" value="${esc(c.name)}" placeholder="例如：某某有限公司 财务部"></label>
          <div class="field"><span>logo（PNG / JPG，1MB 以内，方形最好）</span>
            <div class="co-logo-row"><span class="co-logo-prev">${appLogo()}</span>
              <label class="btn ghost mini"><input type="file" accept="image/png,image/jpeg,image/webp" hidden onchange="A.uploadLogo(this)">上传</label>
              ${c.logoUrl ? `<button class="btn ghost danger mini" onclick="A.removeLogo()">删除</button>` : ""}</div></div>
        </div>`,
      onOk: async () => {
        const r = await api("PUT", "/settings", { companyName: ($("co-name") || {}).value || "" });
        state.company = r; toast("已保存"); render();
      }
    });
  },
  async uploadLogo(input) {
    const file = input.files && input.files[0]; input.value = "";
    if (!file) return;
    if (file.size > 1024 * 1024) return toast("logo 不能超过 1MB");
    const fd = new FormData(); fd.append("file", file);
    try { state.company = await xhrUpload("/api/settings/logo", fd, { timeout: 30000 }); }
    catch (e) { return toast(errMsg(e, "上传失败")); }
    toast("logo 已更新"); render(); A.editCompany();
  },
  async removeLogo() {
    try { state.company = await api("DELETE", "/settings/logo"); } catch (e) { return toast(errMsg(e)); }
    toast("已删除 logo"); render(); A.editCompany();
  },
  /* ---- 改自己的密码 ---- */
  changePassword() {
    modal({
      title: "修改密码", okText: "保存",
      html: `<div class="card">
          <label class="field"><span>原密码</span><input class="in" id="pw-old" type="password" autocomplete="current-password"></label>
          <label class="field"><span>新密码</span><input class="in" id="pw-new" type="password" autocomplete="new-password" placeholder="至少 6 位"></label>
        </div>`,
      onOk: async () => {
        const val = (id) => { const el = $(id); return el ? el.value : ""; };
        await api("PUT", "/me/password", { oldPassword: val("pw-old"), newPassword: val("pw-new") });
        toast("密码已修改");
      }
    });
  },
  /* ---- 员工管理（管理员）：新增 / 编辑共用一个表单；绑定码、解绑、删除在操作菜单里 ---- */
  async addStaff() {
    let d = state.staffList;
    if (!d) { try { d = state.staffList = await api("GET", "/staff"); } catch (e) { toast(errMsg(e, "打不开")); return; } }
    A.staffModal(null, d);
  },
  staffMenu(id) {
    const d = state.staffList;
    const u = d && d.list.find(x => x.id === id);
    if (!u) return;
    if (!u.canEdit) return toast("只有超级管理员能修改管理员账号");
    const item = (js, label, cls) => `<button class="row-item tap ${cls || ""}" onclick="${js}"><div class="row-main"><div class="row-label">${label}</div></div></button>`;
    modal({
      title: u.name, noOk: true, cancelText: "关闭",
      html: `<div class="card">
        ${item(`A.editStaff('${u.id}')`, "编辑资料 / 重置网页密码")}
        ${item(`A.newBindCode('${u.id}')`, u.wxBound ? "生成新的绑定码（换微信时用）" : "生成绑定码")}
        ${u.wxBound ? item(`A.unbindStaff('${u.id}')`, "解绑微信", "danger-row") : ""}
        ${u.role !== "superadmin" && u.id !== me().id ? item(`A.removeStaff('${u.id}')`, "删除员工", "danger-row") : ""}
      </div>`
    });
  },
  editStaff(id) {
    const d = state.staffList;
    const u = d && d.list.find(x => x.id === id);
    if (u) A.staffModal(u, d);
  },
  // u 为空是新增：网页初始密码 123456，同时生成微信绑定码；编辑时多一个「新密码」，留空不改。
  // 只有超级管理员能选「管理员」角色；超级管理员自己的角色不能改
  staffModal(u, d) {
    const roles = u && u.role === "superadmin" ? [["superadmin", "超级管理员"]]
      : [["employee", "员工"]].concat(d.canSetAdmin || (u && u.role === "admin") ? [["admin", "管理员"]] : []);
    modal({
      title: u ? "编辑员工" : "新增员工", okText: "保存",
      html: `${u ? "" : `<div class="m-body">保存后会生成一个 6 位绑定码，发给员工，他在小程序里填手机号和这个码就能绑定微信。电脑网页的初始密码是 123456。</div>`}
        <div class="card">
          <label class="field"><span>姓名</span><input class="in" id="st-name" maxlength="40" autocomplete="off" value="${esc(u ? u.name : "")}"></label>
          <label class="field"><span>手机号</span><input class="in" id="st-phone" type="tel" inputmode="numeric" maxlength="11" autocomplete="off" value="${esc(u ? u.phone : "")}"></label>
          ${u ? `<label class="field"><span>网页登录新密码</span><input class="in" id="st-pw" type="password" maxlength="64" autocomplete="new-password" placeholder="不改就留空"></label>` : ""}
          <label class="field"><span>角色</span><select class="in" id="st-role">${roles.map(r => `<option value="${r[0]}"${u && u.role === r[0] ? " selected" : ""}>${r[1]}</option>`).join("")}</select></label>
        </div>`,
      onOk: async () => {
        const val = k => { const el = $(k); return el ? el.value.trim() : ""; };
        const body = { name: val("st-name"), phone: val("st-phone"), role: val("st-role") };
        if (u && val("st-pw")) body.password = val("st-pw");
        const r = await api(u ? "PUT" : "POST", u ? "/staff/" + u.id : "/staff", body);
        state.staffList = await api("GET", "/staff");
        if (route.v === "staffList") render();
        if (!u) { showBindCode(r.user.name, r.bindCode, r.bindCodeExp); return false; }
        toast("已保存 " + r.user.name);
      }
    });
  },
  async newBindCode(id) {
    const u = (state.staffList.list || []).find(x => x.id === id);
    let r;
    try { r = await api("POST", `/staff/${id}/bind-code`); } catch (e) { return toast(errMsg(e)); }
    state.staffList = await api("GET", "/staff"); render();
    showBindCode(u ? u.name : "", r.code, r.expiresAt);
  },
  unbindStaff(id) {
    const u = (state.staffList.list || []).find(x => x.id === id);
    modal({
      title: `解绑 ${u ? u.name : ""} 的微信？`, danger: true, okText: "解绑",
      body: "他所有已登录的设备（小程序、网页）会立刻退出。换了微信或丢了手机时用，解绑后再生成绑定码让他重新绑定。",
      onOk: async () => { await api("POST", `/staff/${id}/unbind`); toast("已解绑"); state.staffList = await api("GET", "/staff"); render(); }
    });
  },
  removeStaff(id) {
    const u = (state.staffList.list || []).find(x => x.id === id);
    modal({
      title: `删除员工${u ? " " + u.name : ""}？`, danger: true, okText: "删除",
      body: "删除后这个账号不能再登录，微信绑定一起解除；他提交过的报销记录还留着。",
      onOk: async () => { await api("DELETE", "/staff/" + id); toast("已删除"); state.staffList = await api("GET", "/staff"); render(); }
    });
  },
  deleteClaim(id) {
    modal({
      title: "删除这张报销单？", body: "发票图片也会一起删除，删除后无法恢复。", danger: true, okText: "删除",
      onOk: async () => { await api("DELETE", "/claims/" + id); toast("已删除"); goBack(); }
    });
  },

  /* ---- 审批 ---- */
  apTab(t) { if (state.approvals.tab === t) return; state.approvals = { tab: t, list: null }; render(); loadView("approve").then(render).catch(e => toast(errMsg(e))); },
  // stale=true：服务端说单子刚被改过，整页重新拉最新的，别从列表里拿掉
  async afterDecision(id, stale) {
    if (route.v === "claim") await loadView("claim").catch(() => { });
    if (route.v === "approve" && (stale || state.approvals.tab === "done")) await loadView("approve").catch(() => { });
    else if (state.approvals.list && !stale) state.approvals.list = state.approvals.list.filter(c => c.id !== id);
    render(); refreshCounts();
  },
  async approve(id) {
    const c = A.findClaim(id);
    try { await api("POST", `/claims/${id}/approve`, { version: c ? c.version : 0 }); }
    catch (e) {
      toast(errMsg(e));
      if (e && e.status === 409) await A.afterDecision(id, true);
      return;
    }
    toast("已通过");
    await A.afterDecision(id);
  },
  reject(id) {
    modal({
      title: "驳回这张报销？", input: true, placeholder: "驳回原因（选填），比如：发票看不清", okText: "驳回", danger: true,
      onOk: async (reason) => {
        await api("POST", `/claims/${id}/reject`, { reason: reason || "" });
        toast("已驳回");
        A.afterDecision(id);
      }
    });
  },
  approveAll() {
    const l = state.approvals.list || [];
    if (!l.length) return;
    modal({
      title: `全部通过 ${l.length} 笔？`, body: `合计 ${money(sumOf(l))}。建议先点开看过发票再批。`, okText: "全部通过",
      onOk: async () => {
        const r = await api("POST", "/claims/approve-batch", { items: l.map(c => ({ id: c.id, version: c.version })) });
        toast(r.skipped && r.skipped.length ? `已通过 ${r.count} 笔；另有 ${r.skipped.length} 笔刚被修改过，请重新查看` : `已通过 ${r.count} 笔`);
        await loadView("approve").catch(() => { }); render(); refreshCounts();
      }
    });
  },

  /* ---- 统计 / 已报销 ---- */
  // 切月份时先清掉旧数据显示加载中：不然网慢时标题已经是「8月」、下面还是全部月份的单子，点「已报销」会报错范围
  statsMonth(m) { state.stats.month = m; state.stats.data = null; state.stats.open = {}; render(); loadView("stats").then(render).catch(e => toast(errMsg(e))); },
  togglePerson(uid) { state.stats.open[uid] = !state.stats.open[uid]; render(); },
  settle(userId) {
    const d = state.stats.data; if (!d) return;
    const people = userId ? d.people.filter(p => p.userId === userId) : d.people;
    const claims = people.reduce((a, p) => a.concat(p.claims), []);
    if (!claims.length) return;
    const amount = sumOf(claims);
    const who = userId ? people[0].userName : `${people.length} 人`;
    const nFiles = claims.reduce((s, c) => s + c.files.length, 0);
    modal({
      title: userId ? `确认 ${who} 已报销？` : "确认全部已报销？",
      html: `<div class="settle-box">${moneyHtml(amount, "lg")}<div class="settle-sub">${esc(who)} · ${claims.length} 笔 · ${nFiles} 个发票文件</div></div>`,
      okText: "已报销",
      onOk: async () => {
        let r;
        // 带上页面上每张单的版本号：确认期间有单子被改过/被别人报销了，服务端会整批拒绝
        try { r = await api("POST", "/settle", { items: claims.map(c => ({ id: c.id, version: c.version })) }); }
        catch (e) {
          if (e && e.status === 409) { toast(errMsg(e)); state.stats.open = {}; await loadView("stats").catch(() => { }); render(); return; }
          throw e;
        }
        state.stats.open = {};
        await loadView("stats").catch(() => { });
        render(); refreshCounts();
        A.askPurge(r);
      }
    });
  },
  // 报销确认之后再问要不要删记录：删了不占空间；保留的话标记为「已报销」，以后在结清记录里也能删
  askPurge(r) {
    modal({
      title: `已报销 ${r.count} 笔，共 ${money(r.amount)}`,
      html: `<div class="m-body">要把这 ${r.count} 笔记录${r.files ? `和 ${r.files} 个发票文件` : ""}从系统里删除吗？删除后无法恢复。<br>
        选「保留」会标记为已报销，以后也可以在「结清记录」里再删。</div>`,
      okText: "删除", danger: true, cancelText: "保留",
      onOk: async () => {
        const x = await api("POST", `/settlements/${r.id}/purge`);
        toast(`已删除 ${x.count} 笔记录`);
        await loadView("stats").catch(() => { }); render();
      },
      onCancel: () => toast("已保留，标记为已报销")
    });
  },
  // 删结清记录这一行；这次报销还保留着的记录和发票一起删（确认框里写清楚会删什么）
  deleteSettlement(id) {
    const s = (state.settlements || []).find(x => x.id === id);
    if (!s) return;
    modal({
      title: "删除这条结清记录？",
      body: s.kept ? `${s.payees} · ${money(s.amount)}。还保留着的 ${s.kept} 笔报销记录和发票文件会一起删除，删除后无法恢复。`
        : `${s.payees} · ${s.count} 笔 · ${money(s.amount)}。只删这一条记录，删除后无法恢复。`,
      danger: true, okText: "删除",
      onOk: async () => {
        await api("DELETE", "/settlements/" + id);
        toast("已删除");
        await loadView("stats").catch(() => { }); render();
      }
    });
  },
  // 把统计页当前显示的单子导出成一个 Excel（照片嵌在表格里，PDF 写文件名），不影响任何数据
  exportStats() { return A.download("/api/export", "报销明细.xlsx"); },
  // 发票原件打成一个 zip（每人一个文件夹）
  exportFiles() { return A.download("/api/export-files", "发票原件.zip"); },
  async download(url, fallbackName) {
    const d = state.stats.data;
    if (!d || !d.count) return;
    const ids = d.people.reduce((a, p) => a.concat(p.claims.map(c => c.id)), []);
    toast("正在导出…", true);
    let r;
    try {
      r = await fetch(url, {
        method: "POST",
        headers: { Authorization: "Bearer " + state.token, "Content-Type": "application/json" },
        body: JSON.stringify({ ids })
      });
    } catch (e) { return toast("网络不通，导出失败"); }
    if (!r.ok) {
      let j = null; try { j = await r.json(); } catch (e) { }
      return toast((j && j.error) || "导出失败");
    }
    const blob = await r.blob();
    const name = fileNameFromDisposition(r.headers.get("Content-Disposition")) || fallbackName;
    const ok = await saveBlob(blob, name);
    toast(ok ? "已导出" : "没有保存");
  },

  /* ---- 通知 ---- */
  async readAll() {
    try { await api("POST", "/notifications/read-all"); } catch (e) { return toast(errMsg(e)); }
    (state.notifs || []).forEach(n => { n.read = true; });
    state.counts.unread = 0; render();
  },
  async openNotif(id, claimId) {
    const n = (state.notifs || []).find(x => x.id === id);
    if (n && !n.read) {
      n.read = true; state.counts.unread = Math.max(0, state.counts.unread - 1);
      api("POST", `/notifications/${id}/read`).catch(() => { });
    }
    if (claimId) A.openClaim(claimId); else render();
  },

  /* ---- 安装到主屏 ---- */
  async install() {
    if (isStandalone()) return toast("已经是从桌面图标打开的了");
    if (deferredInstall) {                      // 安卓 / 电脑 Chrome、Edge：直接弹系统安装框
      deferredInstall.prompt();
      try { await deferredInstall.userChoice; } catch (e) { }
      deferredInstall = null;
      return;
    }
    const ua = navigator.userAgent || "";
    let steps;
    if (/MicroMessenger/i.test(ua)) {
      steps = `<div class="guide-step"><b>1.</b> 点右上角 <b>···</b> 菜单</div>
        <div class="guide-step"><b>2.</b> 选「在浏览器打开」（Safari 或手机自带浏览器）</div>
        <div class="guide-step"><b>3.</b> 再按浏览器里的步骤添加到主屏</div>
        <div class="guide-note">微信内置浏览器不能直接安装，要先用系统浏览器打开</div>`;
    } else if (isIOS()) {
      steps = `<div class="guide-step"><b>1.</b> 点底部的 <span class="ios-share"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12M8 7l4-4 4 4"/><path d="M6 12v7a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1v-7"/></svg></span> 分享按钮</div>
        <div class="guide-step"><b>2.</b> 在菜单里找到 <b>「添加到主屏幕」</b></div>
        <div class="guide-step"><b>3.</b> 右上角点「添加」，桌面就出现图标了</div>`;
    } else if (isMobileDevice()) {
      steps = `<div class="guide-step"><b>1.</b> 点浏览器右上角 <b>⋮</b> 菜单</div>
        <div class="guide-step"><b>2.</b> 选 <b>「安装应用」</b> 或「添加到主屏幕」</div>
        <div class="guide-step"><b>3.</b> 确认，桌面就出现图标了</div>`;
    } else {
      steps = `<div class="guide-step"><b>1.</b> 用 Chrome 或 Edge 打开本页</div>
        <div class="guide-step"><b>2.</b> 点地址栏右侧的 <b>「安装」</b> 图标（或菜单里的「安装费用报销」）</div>
        <div class="guide-step"><b>3.</b> 之后从桌面/开始菜单直接打开</div>`;
    }
    modal({ title: isMobileDevice() ? "装到手机主屏" : "安装到电脑", html: `<div class="guide">${steps}</div>`, okText: "知道了" });
  },

  /* ---- 弹窗 / 大图 ---- */
  async modalOk() {
    const o = modalState; if (!o) return;
    const input = $("m-input");
    const btn = $("m-ok"); if (btn) btn.disabled = true;
    try {
      const keep = o.onOk ? await o.onOk(input ? input.value.trim() : undefined) : undefined;
      if (keep === false) { if (btn) btn.disabled = false; return; }
    } catch (e) {
      if (btn) btn.disabled = false;
      toast(errMsg(e)); return;
    }
    if (modalState === o) closeModal();      // onOk 里接着弹了新的弹窗就别关
  },
  modalCancel() { const o = modalState; closeModal(); if (o && o.onCancel) o.onCancel(); },
  lightboxFromEl(el) {
    let photos;
    try { photos = JSON.parse(el.getAttribute("data-gallery")); } catch (e) { return; }
    openLightbox(photos, +el.getAttribute("data-i") || 0, el.getBoundingClientRect ? el.getBoundingClientRect() : null);
  },
  lbStep(d) { lbGo(d); },
  closeLightbox(dir, vy) { closeLightboxNow(dir || 0, vy || 0, false); }
};

/* ================= 启动 ================= */
window.go = go; window.goBack = goBack; window.A = A;
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); deferredInstall = e; });
window.addEventListener("appinstalled", () => { deferredInstall = null; toast("已安装到桌面"); });
document.addEventListener("keydown", (e) => {
  if (lightbox) return;            // 大图查看器自己处理按键
  if (modalState && e.key === "Escape") { A.modalCancel(); return; }
  if (route.v === "form" && (e.metaKey || e.ctrlKey) && e.key === "Enter") A.submitForm();
});

// 电脑上把 PDF / 发票图片拖进发票框，或截图后 Ctrl+V 粘贴。
// 只拦拖进来的文件：拖到框外也不会让浏览器直接打开文件、把填了一半的表单冲掉；拖文字进输入框照常
(function setupDropPaste() {
  const zoneOf = t => t && t.closest ? t.closest("[data-drop]") : null;
  const hasFiles = e => !!e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], "Files") >= 0;
  document.addEventListener("dragover", e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    const z = zoneOf(e.target); if (z) z.classList.add("drop");
  });
  document.addEventListener("dragleave", e => { const z = zoneOf(e.target); if (z && !z.contains(e.relatedTarget)) z.classList.remove("drop"); });
  document.addEventListener("drop", e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    const z = zoneOf(e.target);
    if (z) { z.classList.remove("drop"); A.queuePhotos(Array.prototype.slice.call(e.dataTransfer.files)); }
  });
  document.addEventListener("paste", e => {
    if (route.v !== "form" || !state.form) return;
    const files = Array.prototype.slice.call((e.clipboardData && e.clipboardData.files) || []).filter(looksLikeImage);
    if (files.length) { e.preventDefault(); A.queuePhotos(files); }
  });
})();

(async function boot() {
  // ?v=approve 之类的参数直接进那一页
  let startV = "";
  try {
    startV = new URLSearchParams(location.search).get("v") || "";
    if (location.search) history.replaceState(null, "", "/");
  } catch (e) { }
  // 公司名称和 logo 登录页就要用，先拉（失败了就用默认的）
  const pub = api("GET", "/settings/public").then(r => { state.company = { name: r.name, logoUrl: r.logoUrl }; }).catch(() => { });
  if (state.token) {
    showWelcome = true; render();
    const p = api("GET", "/me").then(r => applyMe(r)).catch(e => {
      if (e && e.network) toast("网络不通，请检查网络后刷新", true);
    });
    await Promise.all([p, pub, sleep(700)]);
  } else await pub;
  showWelcome = false;
  if (me()) {
    startPoll();
    go(TOP_VIEWS.indexOf(startV) >= 0 ? startV : "home");
  } else {
    render();
  }
})();
