"use strict";
/**
 * 报销系统 API（电脑网页和微信小程序共用）。流程：
 *   员工提交报销（类别/金额/日期/事由/发票 PDF 或照片）→ 两个审批人里任意一个通过或驳回
 *   → 月底在「统计」里按人看已通过的金额 → 确认「已报销」
 *   → 再问要不要删除这批记录和发票（删了不占空间；保留的以后也能在「结清记录」里删）。
 *   另有「导出明细」（Excel，图片嵌在表格里，PDF 写文件名）和「下载发票原件」（zip），跟报销流程不绑定。
 *
 * 谁能做什么：
 *   - 所有员工：提交报销；看、改、删自己没通过的单
 *   - 审批人（管理员任命，最多两个，任意一个批了就算）：审批、确认已报销、删除报销记录。
 *     审批人自己提交的单交给另一个审批人；只有他一个审批人时直接算通过
 *   - 管理员：管员工、任命审批人、改公司名称和 logo；能看审批和统计、导出，但不是审批人时不能操作
 *   - 一个审批人都没任命时，管理员们暂时兼任审批人
 *
 * "看到的必须就是现在的"：审批和确认已报销时，前端带上每张单的版本号（updated_at），单子在这期间被改过就拒绝。
 * node:sqlite 是同步 API，handler 里抛的异常 express 会直接交给错误中间件（async 的 handler 自己 catch）。
 */
const express = require("express");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const JSZip = require("jszip");
const { db, tx, uid, users, settings, filesOf, FILE_DIR, TMP_DIR, DATA_DIR } = require("./db");
const A = require("./auth");
const W = require("./wx");
const { buildExport } = require("./export");

const router = express.Router();

const DAY = 86400000;
const MAX_FILES = 30;           // 一张报销单最多挂多少个发票文件
const CATEGORIES = ["车费", "餐费", "其他"];
const bad = (msg, status) => Object.assign(new Error(msg), { status: status || 400 });
const money = (cents) => {
  const [i, d] = (Math.abs(cents) / 100).toFixed(2).split(".");
  return (cents < 0 ? "-" : "") + "¥" + i.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "." + d;
};
const catText = (r) => r.category === "其他" && r.category_note ? `其他（${r.category_note}）` : r.category;
const getClaim = (id) => db.prepare("SELECT * FROM claims WHERE id = ?").get(String(id || ""));
// 这个人有权看的单；没有或看不到一律 404（不透露别人的单存不存在）
function visibleClaim(req, id) {
  const r = getClaim(id);
  if (!r || !canView(req.user, r)) throw bad("报销单不存在或已删除", 404);
  return r;
}
const claimDir = (id) => path.join(FILE_DIR, id);
const inList = (arr) => arr.map(() => "?").join(",");
const idList = (v) => [...new Set((Array.isArray(v) ? v : []).map(String))].slice(0, 5000);
const versionOf = (r) => r.updated_at || r.created_at;
const nextVersion = (r) => Math.max(Date.now(), versionOf(r) + 1);
const pad = (n) => String(n).padStart(2, "0");
const stamp = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };

/* ---------------- 权限 ---------------- */
const OPEN = (r) => r.status === "pending" || r.status === "rejected";
const isOwner = (u, r) => r.user_id === u.id;
// 某人提交的单该交给谁审：除他自己以外的审批人（他就是唯一的审批人时为空 → 直接算通过）
const reviewersFor = (u) => A.approverUsers().filter((x) => x.id !== u.id);
const canView = (u, r) => isOwner(u, r) || A.canViewApprovals(u);
const canEdit = (u, r) => isOwner(u, r) && OPEN(r);
const canDelete = (u, r) => (isOwner(u, r) && OPEN(r)) || A.isApprover(u);
// 审批人不能批自己的单（还有别的审批人时）
const canDecide = (u, r) => A.isApprover(u) && r.status !== "settled" && (!isOwner(u, r) || !reviewersFor(u).length);
const settleable = (r) => r.status === "approved";
const notApproverMsg = (u) => (A.isAdmin(u) ? "你现在只能查看，审批和报销要由审批人来操作" : "只有审批人可以操作");
const requireUser = (ok, msg) => (req, res, next) =>
  ok(req.user) ? next() : res.status(403).json({ error: typeof msg === "function" ? msg(req.user) : msg });
const approverRequired = requireUser(A.isApprover, notApproverMsg);
const approvalViewRequired = requireUser(A.canViewApprovals, "没有权限");
const adminRequired = requireUser(A.isAdmin, "只有管理员可以操作");

function claimPublic(r, u) {
  return {
    id: r.id, userId: r.user_id, userName: r.user_name,
    approverId: r.approver_id || "", approverName: r.approver_name || "",
    category: r.category, categoryNote: r.category_note || "", categoryText: catText(r),
    amount: r.amount_cents, spentOn: r.spent_on, reason: r.reason,
    status: r.status, rejectReason: r.reject_reason || "", createdAt: r.created_at, decidedAt: r.decided_at,
    settledAt: r.settled_at || null, version: versionOf(r),
    files: filesOf(r).map((f) => ({ id: f.id, name: f.name, type: f.type, size: f.size, url: A.signedFileUrl(r.id, f.id) })),
    can: { edit: canEdit(u, r), delete: canDelete(u, r), decide: canDecide(u, r) && r.status !== "settled" }
  };
}

/* ---------------- 通知：站内 + 小程序订阅消息（+ 新单发企业微信群） ----------------
 * msg: { kind: "todo" | "result", vars, page }。站内通知一定有；订阅消息要对方在小程序里点过「允许」才收得到 */
function notify(userIds, text, claimId, msg) {
  const ids = [...new Set(userIds.filter(Boolean))];
  const now = Date.now();
  for (const id of ids) {
    db.prepare("INSERT INTO notifications(id,user_id,claim_id,text,created_at) VALUES(?,?,?,?,?)").run(uid(), id, claimId || null, text, now);
    const u = users.byId(id);
    if (msg && u && u.openid) W.subscribe(u.openid, msg.kind, msg.vars, msg.page);
  }
}
const claimVars = (r, extra) => Object.assign({
  name: r.user_name, amount: (r.amount_cents / 100).toFixed(2) + "元", category: catText(r),
  reason: r.reason || catText(r), date: r.spent_on, time: stamp(Date.now())
}, extra || {});

/* ---------------- 登录（带失败次数限制） ---------------- */
const LOGIN_WINDOW = 15 * 60 * 1000, PHONE_LIMIT = 8, IP_LIMIT = 40, BIND_LIMIT = 5;
const loginFails = new Map();
const isBlocked = (key, limit) => {
  const x = loginFails.get(key);
  return !!x && Date.now() - x.t <= LOGIN_WINDOW && x.n >= limit;
};
function noteFail(key) {
  const now = Date.now(), x = loginFails.get(key);
  if (!x || now - x.t > LOGIN_WINDOW) loginFails.set(key, { n: 1, t: now }); else x.n++;
  if (loginFails.size > 10000) for (const [k, v] of loginFails) if (now - v.t > LOGIN_WINDOW) loginFails.delete(k);
}
// 只有请求来自本机的反向代理时才信 X-Forwarded-For
function clientIp(req) {
  const remote = String(req.socket.remoteAddress || "");
  const fromProxy = /^(::ffff:)?127\./.test(remote) || remote === "::1";
  const fwd = fromProxy ? String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() : "";
  return fwd || remote;
}

router.post("/login", async (req, res, next) => {
  try {
    const phone = String((req.body || {}).phone || "").trim().slice(0, 32);
    const password = String((req.body || {}).password || "");
    const ip = clientIp(req);
    if (isBlocked("p:" + phone, PHONE_LIMIT) || isBlocked("ip:" + ip, IP_LIMIT)) {
      return res.status(429).json({ error: "密码错误次数太多，请 15 分钟后再试" });
    }
    const u = users.byPhone(phone);
    const ok = await A.verifyPassword(password, u && u.password_hash);
    if (!u || !ok) { noteFail("p:" + phone); noteFail("ip:" + ip); throw bad("手机号或密码不正确"); }
    loginFails.delete("p:" + phone);
    res.json({ token: A.signToken(u), user: A.userPublic(u) });
  } catch (e) { next(e); }
});

/* ---------------- 小程序登录 / 绑定 ----------------
 * 1. 小程序 wx.login 拿 code → POST /wx/login：已绑定的人直接拿到 token；没绑定的拿到 ticket（10 分钟有效）
 * 2. 没绑定：员工填手机号 + 管理员给的 6 位绑定码 → POST /wx/bind（带 ticket）→ 绑上，拿到 token
 * 同一个手机号 15 分钟内绑定码错 5 次就锁住 */
router.get("/wx/config", (req, res) => res.json(W.publicConfig()));

router.post("/wx/login", async (req, res, next) => {
  try {
    const openid = await W.code2openid((req.body || {}).code);
    const u = users.byOpenid(openid);
    if (u) return res.json({ token: A.signToken(u), user: A.userPublic(u) });
    res.json({ needBind: true, ticket: A.signTicket(openid) });
  } catch (e) { next(e); }
});

router.post("/wx/bind", (req, res) => {
  const b = req.body || {};
  const openid = A.verifyTicket(b.ticket);
  if (!openid) throw bad("绑定超时了，请重新打开小程序再试", 401);
  const phone = String(b.phone || "").trim().slice(0, 32);
  const code = String(b.code || "").trim();
  const ip = clientIp(req);
  if (isBlocked("b:" + phone, BIND_LIMIT) || isBlocked("bip:" + ip, IP_LIMIT)) {
    throw bad("绑定码错误次数太多，请 15 分钟后再试", 429);
  }
  const u = users.byPhone(phone);
  if (!u || !A.bindCodeOk(u, code)) {
    noteFail("b:" + phone); noteFail("bip:" + ip);
    throw bad("手机号或绑定码不对（绑定码 7 天有效、只能用一次，过期了请找管理员重新生成）");
  }
  const other = users.byOpenid(openid);
  if (other && other.id !== u.id) throw bad(`这个微信已经绑定了 ${other.name}，请先让管理员解绑`);
  loginFails.delete("b:" + phone);
  users.bindOpenid(u.id, openid);
  const fresh = users.byId(u.id);
  res.json({ token: A.signToken(fresh), user: A.userPublic(fresh) });
});

/* ---------------- 当前用户 ---------------- */
router.get("/me", A.authRequired, (req, res) => {
  const u = req.user;
  const canViewAp = A.canViewApprovals(u);
  res.json({
    user: A.userPublic(u), company: companyPublic(),
    counts: {
      // 待批数：审批人不算自己的单（自己的要别人批）；只读的管理员看全部
      toApprove: !canViewAp ? 0 : db.prepare("SELECT COUNT(*) c FROM claims WHERE status='pending' AND user_id<>?")
        .get(A.isApprover(u) && reviewersFor(u).length ? u.id : "").c,
      unread: db.prepare("SELECT COUNT(*) c FROM notifications WHERE user_id=? AND read_at IS NULL").get(u.id).c
    },
    canView: canViewAp, canAct: A.isApprover(u),
    approvers: A.approvers().map((x) => ({ id: x.id, name: x.name })),
    categories: CATEGORIES
  });
});

router.put("/me/password", A.authRequired, async (req, res, next) => {
  try {
    const oldPassword = String((req.body || {}).oldPassword || "");
    const newPassword = String((req.body || {}).newPassword || "");
    const ok = await A.verifyPassword(oldPassword, req.user.password_hash);
    if (!ok) throw bad("原密码不对");
    if (newPassword.length < 6) throw bad("新密码至少 6 位");
    users.setPassword(req.user.id, A.hashPassword(newPassword));
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* ---------------- 公司名称和 logo（管理员在后台填，登录页、小程序顶部显示） ---------------- */
function companyPublic() {
  const logo = settings.get("logo");
  return { name: settings.get("company_name"), logoUrl: logo ? "/api/logo?v=" + encodeURIComponent(settings.get("logo_ver") || "1") : "" };
}
router.get("/settings/public", (req, res) => res.json(Object.assign(companyPublic(), { categories: CATEGORIES })));

router.put("/settings", A.authRequired, adminRequired, (req, res) => {
  settings.set("company_name", String((req.body || {}).companyName || "").trim().slice(0, 40));
  res.json(companyPublic());
});

const IMG_SIG = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp" };
const logoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 1024 * 1024, files: 1, fields: 2 } });
router.post("/settings/logo", A.authRequired, adminRequired, logoUpload.single("file"), (req, res) => {
  const t = req.file && sniff(req.file.buffer);
  if (!t || !IMG_SIG[t.type]) throw bad("logo 只支持 PNG / JPG / WebP 图片，1MB 以内");
  const old = settings.get("logo");
  const name = "logo" + t.ext;
  fs.writeFileSync(path.join(DATA_DIR, name), req.file.buffer);
  if (old && old !== name) fs.rmSync(path.join(DATA_DIR, old), { force: true });
  settings.set("logo", name);
  settings.set("logo_ver", String(Date.now()));
  res.json(companyPublic());
});
router.delete("/settings/logo", A.authRequired, adminRequired, (req, res) => {
  const old = settings.get("logo");
  if (old) fs.rmSync(path.join(DATA_DIR, old), { force: true });
  settings.set("logo", "");
  res.json(companyPublic());
});
router.get("/logo", (req, res) => {
  const name = settings.get("logo");
  if (!/^logo\.(png|jpg|webp)$/.test(name) || !fs.existsSync(path.join(DATA_DIR, name))) throw bad("没有 logo", 404);
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.sendFile(path.join(DATA_DIR, name));
});

/* ---------------- 任命审批人（管理员）：最多两个，可以只设一个，传空数组 = 取消任命（管理员兼任） ---------------- */
router.get("/approvers", A.authRequired, adminRequired, (req, res) => {
  res.json({
    approvers: A.approvers().map((u) => ({ id: u.id, name: u.name })),
    staff: users.active().map((u) => ({ id: u.id, name: u.name, roleLabel: A.roleLabel(u) })),
    max: A.MAX_APPROVERS
  });
});
router.put("/approvers", A.authRequired, adminRequired, (req, res) => {
  const ids = idList((req.body || {}).userIds);
  if (ids.length > A.MAX_APPROVERS) throw bad(`审批人最多 ${A.MAX_APPROVERS} 个`);
  for (const id of ids) {
    const u = users.byId(id);
    if (!u || u.deleted) throw bad("有员工不存在或已经离职了");
  }
  const before = new Set(A.approvers().map((u) => u.id));
  A.setApprovers(ids);
  for (const id of ids) {
    if (!before.has(id) && id !== req.user.id) notify([id], `${req.user.name} 任命你为报销审批人`, null);
  }
  for (const id of before) {
    if (!ids.includes(id) && id !== req.user.id) notify([id], "你不再负责审批报销", null);
  }
  res.json({ approvers: A.approvers().map((u) => ({ id: u.id, name: u.name })) });
});

/* ---------------- 员工管理：在 staff.js ---------------- */
router.use(require("./staff"));

/* ---------------- 发票上传 ----------------
 * 以 PDF 为主（电子发票），也收照片（JPG / PNG / WebP）。选完就逐个上传，提交报销时只带文件 id。
 * 不信客户端报的类型（小程序上传时类型常常是空的）：看文件头判断，判断不出来的一律拒收。
 * 文件先放在临时目录，uploads 表记着是谁传的；提交报销时按 id 认领，没人认领的一天后自动清掉。 */
const PDF_MAX = 20 * 1024 * 1024, IMG_MAX = 10 * 1024 * 1024;
function sniff(b) {
  if (!b || b.length < 12) return null;
  const s = (a, z) => b.subarray(a, z).toString("latin1");
  if (s(0, 5) === "%PDF-") return { type: "application/pdf", ext: ".pdf" };
  if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return { type: "image/jpeg", ext: ".jpg" };
  if (b[0] === 0x89 && s(1, 4) === "PNG") return { type: "image/png", ext: ".png" };
  if (s(0, 4) === "RIFF" && s(8, 12) === "WEBP") return { type: "image/webp", ext: ".webp" };
  return null;
}
function sniffFile(p) {
  const b = Buffer.alloc(16);
  const fd = fs.openSync(p, "r");
  try { fs.readSync(fd, b, 0, 16, 0); } finally { fs.closeSync(fd); }
  return sniff(b);
}
const FILE_ID_RE = /^[A-Za-z0-9_-]+\.[a-z]+$/;
const upload = multer({
  storage: multer.diskStorage({ destination: TMP_DIR, filename: (req, f, cb) => cb(null, uid() + ".part") }),
  limits: { fileSize: PDF_MAX, files: 1, fields: 5 }
});
// busboy 默认按 latin1 解析文件名，中文会变乱码；能按 UTF-8 还原就还原
const fixName = (s) => {
  s = String(s || "");
  const t = Buffer.from(s, "latin1").toString("utf8");
  return (/[\u0080-ÿ]/.test(s) && !t.includes("�") ? t : s).slice(0, 120);
};
// 文件名：小程序传上来的临时文件名没意义，用它另外带的 name；后缀跟实际类型走
function cleanName(raw, ext) {
  const base = String(raw || "").replace(/[\\/:*?"<>|\r\n]/g, "_").replace(/\.[^.]*$/, "").trim().slice(0, 80) || "发票";
  return base + ext;
}

// 每人最多攒这么多个没提交的文件，防止有人一直传把盘塞满
const MAX_STAGED = 60;
function stagedRoom(req, res, next) {
  const n = db.prepare("SELECT COUNT(*) c FROM uploads WHERE user_id=?").get(req.user.id).c;
  next(n >= MAX_STAGED ? bad("传了太多还没提交的文件，请先提交或刷新后再传", 429) : undefined);
}
router.post("/upload", A.authRequired, stagedRoom, upload.single("file"), (req, res) => {
  const f = req.file;
  if (!f) throw bad("没有收到文件");
  const t = sniffFile(f.path);
  if (!t) { fs.rmSync(f.path, { force: true }); throw bad("只支持 PDF 或 JPG / PNG / WebP 图片"); }
  if (t.type !== "application/pdf" && f.size > IMG_MAX) { fs.rmSync(f.path, { force: true }); throw bad("图片不能超过 10MB"); }
  const id = uid() + t.ext;
  fs.renameSync(f.path, path.join(TMP_DIR, id));
  const name = cleanName((req.body && req.body.name) || fixName(f.originalname), t.ext);
  db.prepare("INSERT INTO uploads(id,user_id,name,type,size,created_at) VALUES(?,?,?,?,?,?)")
    .run(id, req.user.id, name, t.type, f.size, Date.now());
  res.json({ id, name, type: t.type, size: f.size });
});

/* ---------------- 提交 / 修改 / 删除 ---------------- */
// ids：前端按显示顺序给的文件 id。报销单上原有的照留；新的必须是本人传上来、还没被认领的
function pickFiles(me, ids, old) {
  if (!Array.isArray(ids)) throw bad("缺少发票清单，请刷新后重试");
  ids = [...new Set(ids.map(String))];
  if (ids.length > MAX_FILES) throw bad(`一张报销单最多 ${MAX_FILES} 个文件`);
  const oldById = new Map(old.map((x) => [x.id, x]));
  const staged = [];
  const files = ids.map((id) => {
    if (oldById.has(id)) return oldById.get(id);
    const u = FILE_ID_RE.test(id) ? db.prepare("SELECT * FROM uploads WHERE id=? AND user_id=?").get(id, me.id) : null;
    if (!u || !fs.existsSync(path.join(TMP_DIR, id))) throw bad("有发票文件已失效，请删掉后重新添加");
    staged.push(u.id);
    return { id: u.id, name: u.name, type: u.type, size: u.size };
  });
  return { files, staged };
}
// 把认领的文件挪进报销单目录，再在一个事务里写单子、删 uploads 记录；任何一步失败就把文件挪回去
function saveWithStaged(claimId, staged, isNew, write) {
  try {
    if (staged.length) {
      fs.mkdirSync(claimDir(claimId), { recursive: true });
      for (const id of staged) fs.renameSync(path.join(TMP_DIR, id), path.join(claimDir(claimId), id));
    }
    tx(() => {
      write();
      if (staged.length) db.prepare(`DELETE FROM uploads WHERE id IN (${inList(staged)})`).run(...staged);
    });
  } catch (e) {
    for (const id of staged) try { fs.renameSync(path.join(claimDir(claimId), id), path.join(TMP_DIR, id)); } catch (err) { }
    if (isNew) fs.rmSync(claimDir(claimId), { recursive: true, force: true });
    throw e;
  }
}
// 严格的日期：真实存在的日子，2000 年以后，不能是未来（留两天时区余量）
function validYmd(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ""));
  if (!m) return false;
  const y = +m[1], mo = +m[2], d = +m[3];
  const t = Date.UTC(y, mo - 1, d), dt = new Date(t);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return false;
  return y >= 2000 && t <= Date.now() + 2 * DAY;
}

function parseClaimBody(req) {
  const b = req.body || {};
  const category = String(b.category || "").trim();
  if (!CATEGORIES.includes(category)) throw bad("请选择类别");
  // 「其他」必须写清楚是什么费用；别的类别不存说明
  const note = category === "其他" ? String(b.categoryNote || "").trim().slice(0, 30) : "";
  if (category === "其他" && !note) throw bad("选了「其他」，请写明是什么费用");
  const amount = String(b.amount || "").trim();
  if (!/^\d+(\.\d{1,2})?$/.test(amount)) throw bad("金额格式不对（最多两位小数）");
  const cents = Math.round(Number(amount) * 100);
  if (cents <= 0) throw bad("金额要大于 0");
  if (cents > 10000000000) throw bad("金额太大了，请检查");
  const spentOn = String(b.spentOn || "");
  if (!validYmd(spentOn)) throw bad("日期不对，请重新选择");
  const reason = String(b.reason || "").trim().slice(0, 500);
  return { category, note, cents, spentOn, reason };
}

// 交给审批人们（两个都通知，谁先批都行），另外发一条到企业微信群（配了的话）
function notifySubmitted(me, claimId, edited) {
  const r = getClaim(claimId);
  const text = `${me.name} ${edited || "提交了"}报销：${catText(r)} ${money(r.amount_cents)}，等待审批`;
  notify(reviewersFor(me).map((u) => u.id), text, claimId,
    { kind: "todo", vars: claimVars(r, { status: "待审批" }), page: "pages/approve/approve" });
  W.wecom(text);
}

router.post("/claims", A.authRequired, (req, res) => {
  const me = req.user;
  const f = parseClaimBody(req);
  const { files, staged } = pickFiles(me, (req.body || {}).files || [], []);
  const id = uid();
  const self = A.isApprover(me) && !reviewersFor(me).length;   // 只有他一个审批人：自己的单直接算通过
  const now = Date.now();
  saveWithStaged(id, staged, true, () => {
    db.prepare(`INSERT INTO claims(id,user_id,user_name,approver_id,approver_name,category,category_note,amount_cents,spent_on,reason,files,status,created_at,decided_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, me.id, me.name, self ? me.id : "", self ? me.name : "", f.category, f.note, f.cents, f.spentOn, f.reason,
        JSON.stringify(files), self ? "approved" : "pending", now, self ? now : null, now);
  });
  if (!self) notifySubmitted(me, id);
  res.json({ claim: claimPublic(getClaim(id), me) });
});

router.put("/claims/:id", A.authRequired, (req, res) => {
  const me = req.user;
  const r = getClaim(req.params.id);
  if (!r || !isOwner(me, r)) throw bad("报销单不存在", 404);
  if (!canEdit(me, r)) throw bad("已通过或已报销的单子不能再修改");
  const f = parseClaimBody(req);
  // files 必须是完整清单：没带或格式不对就整个拒绝，不能当成"全部删掉"
  const old = filesOf(r);
  const { files, staged } = pickFiles(me, (req.body || {}).files, old);
  const self = A.isApprover(me) && !reviewersFor(me).length;
  const v = nextVersion(r);
  saveWithStaged(r.id, staged, false, () => {
    db.prepare(`UPDATE claims SET approver_id=?, approver_name=?, category=?, category_note=?, amount_cents=?, spent_on=?, reason=?, files=?,
        status=?, reject_reason=NULL, decided_at=?, updated_at=? WHERE id=?`)
      .run(self ? me.id : "", self ? me.name : "", f.category, f.note, f.cents, f.spentOn, f.reason, JSON.stringify(files),
        self ? "approved" : "pending", self ? v : null, v, r.id);
  });
  // 数据库更新成功之后才删掉被移除的旧文件
  const keep = new Set(files.map((x) => x.id));
  for (const x of old) if (!keep.has(x.id)) try { fs.rmSync(path.join(claimDir(r.id), x.id), { force: true }); } catch (e) { }
  if (!self) notifySubmitted(me, r.id, r.status === "rejected" ? "修改后重新提交了" : "修改了");
  res.json({ claim: claimPublic(getClaim(r.id), me) });
});

function removeClaims(ids) {
  if (!ids.length) return;
  db.prepare(`DELETE FROM claims WHERE id IN (${inList(ids)})`).run(...ids);
  db.prepare(`DELETE FROM notifications WHERE claim_id IN (${inList(ids)})`).run(...ids);
}
const removeClaimFiles = (ids) => ids.forEach((id) => {
  try { fs.rmSync(claimDir(id), { recursive: true, force: true }); }
  catch (e) { console.error("[files] 删除失败", id, e.message); }
});

router.delete("/claims/:id", A.authRequired, (req, res) => {
  const r = visibleClaim(req, req.params.id);
  if (!canDelete(req.user, r)) throw bad("已通过或已报销的单子不能删除");
  tx(() => removeClaims([r.id]));
  removeClaimFiles([r.id]);
  res.json({ ok: true });
});

/* ---------------- 查询 ---------------- */
router.get("/claims/mine", A.authRequired, (req, res) => {
  const rows = db.prepare("SELECT * FROM claims WHERE user_id=? ORDER BY spent_on DESC, created_at DESC").all(req.user.id);
  res.json({ list: rows.map((r) => claimPublic(r, req.user)) });
});

// 审批页：tab=pending 所有待审批的（先提交的在前）；tab=done 已处理的
router.get("/claims/approvals", A.authRequired, approvalViewRequired, (req, res) => {
  const pending = req.query.tab !== "done";
  const rows = pending
    ? db.prepare("SELECT * FROM claims WHERE status='pending' ORDER BY created_at ASC").all()
    : db.prepare("SELECT * FROM claims WHERE status<>'pending' ORDER BY decided_at DESC LIMIT 200").all();
  res.json({ list: rows.map((r) => claimPublic(r, req.user)) });
});

router.get("/claims/:id", A.authRequired, (req, res) => {
  res.json({ claim: claimPublic(visibleClaim(req, req.params.id), req.user) });
});

/* ---------------- 审批（两个审批人任意一个） ---------------- */
const STALE_MSG = "这张单刚被修改或已被另一位审批人处理，请刷新后重新查看";
// 通过或驳回：记下实际审批的人、换新版本号、通知报销人。已经是这个状态就什么都不做，返回 false。
// 通过要核对版本号（看到的必须就是现在的，钱不能批错）；驳回不用
function decide(me, r, status, opts) {
  const reason = (opts && opts.reason) || "";
  if (r.status === "settled") throw bad(status === "approved" ? "这张单已经报销了" : "这张单已经报销了，不能再驳回");
  if (!canDecide(me, r)) throw bad(A.isApprover(me) ? "自己的报销要由另一位审批人审批" : notApproverMsg(me), 403);
  if (status === "approved" && Number(opts && opts.version) !== versionOf(r)) throw bad(STALE_MSG, 409);
  if (r.status === status) return false;
  const v = nextVersion(r);
  db.prepare("UPDATE claims SET status=?, approver_id=?, approver_name=?, reject_reason=?, decided_at=?, updated_at=? WHERE id=?")
    .run(status, me.id, me.name, reason || null, v, v, r.id);
  if (r.user_id !== me.id) {
    const ok = status === "approved";
    notify([r.user_id], `你的报销 ${catText(r)} ${money(r.amount_cents)} ${ok ? `已通过（${me.name}）` : `被驳回${reason ? "：" + reason : ""}`}`, r.id,
      { kind: "result", vars: claimVars(r, { status: ok ? "已通过" : "已驳回", reason: reason || (ok ? "审批通过" : "被驳回") }), page: "pages/detail/detail?id=" + r.id });
  }
  return true;
}

router.post("/claims/approve-batch", A.authRequired, approverRequired, (req, res) => {
  const items = Array.isArray((req.body || {}).items) ? req.body.items.slice(0, 1000) : [];
  let count = 0;
  const skipped = [];
  for (const it of items) {
    const r = getClaim(it && it.id);
    if (!r || r.status !== "pending" || !canDecide(req.user, r)) continue;
    try { if (decide(req.user, r, "approved", { version: it.version })) count++; }
    catch (e) { if (e.status !== 409) throw e; skipped.push(r.id); }
  }
  res.json({ count, skipped });
});

router.post("/claims/:id/approve", A.authRequired, (req, res) => {
  const r = visibleClaim(req, req.params.id);
  decide(req.user, r, "approved", { version: (req.body || {}).version });
  res.json({ claim: claimPublic(getClaim(r.id), req.user) });
});

router.post("/claims/:id/reject", A.authRequired, (req, res) => {
  const r = visibleClaim(req, req.params.id);
  decide(req.user, r, "rejected", { reason: String((req.body || {}).reason || "").trim().slice(0, 200) });
  res.json({ claim: claimPublic(getClaim(r.id), req.user) });
});

/* ---------------- 月底统计 / 导出 / 已报销 ---------------- */
router.get("/stats", A.authRequired, approvalViewRequired, (req, res) => {
  const me = req.user;
  const q = req.query.month;
  const month = typeof q === "string" && /^\d{4}-\d{2}$/.test(q) ? q : "";
  const monthSql = month ? " AND substr(spent_on,1,7) = ?" : "";
  const monthArgs = month ? [month] : [];

  const months = db.prepare("SELECT DISTINCT substr(spent_on,1,7) m FROM claims WHERE status='approved' ORDER BY m DESC").all().map((x) => x.m);
  const rows = db.prepare(`SELECT * FROM claims WHERE status='approved'${monthSql} ORDER BY spent_on ASC, created_at ASC`).all(...monthArgs);
  const pend = db.prepare(`SELECT COUNT(*) c, COALESCE(SUM(amount_cents),0) s FROM claims WHERE status='pending'${monthSql}`).get(...monthArgs);

  const people = new Map(), cats = new Map();
  let total = 0;
  for (const r of rows) {
    total += r.amount_cents;
    if (!people.has(r.user_id)) people.set(r.user_id, { userId: r.user_id, userName: r.user_name, count: 0, amount: 0, cats: new Map(), claims: [] });
    const p = people.get(r.user_id);
    p.count++; p.amount += r.amount_cents;
    p.cats.set(r.category, (p.cats.get(r.category) || 0) + r.amount_cents);
    p.claims.push(claimPublic(r, me));
    cats.set(r.category, (cats.get(r.category) || 0) + r.amount_cents);
  }
  const catList = (m) => [...m.entries()].map(([category, amount]) => ({ category, amount })).sort((a, b) => b.amount - a.amount);
  res.json({
    month, months, total, count: rows.length,
    byCategory: catList(cats),
    people: [...people.values()].map((p) => Object.assign(p, { cats: catList(p.cats) })).sort((a, b) => b.amount - a.amount),
    pending: { count: pend.c, amount: pend.s }
  });
});

// 要导出的单：只认已通过、还没报销的
function exportRows(req) {
  const ids = idList((req.body || {}).ids);
  if (!ids.length) throw bad("没有要导出的单子");
  const rows = db.prepare(`SELECT * FROM claims WHERE id IN (${inList(ids)})`).all(...ids).filter(settleable);
  if (!rows.length) throw bad("这些单子已经报销或还没通过审批");
  return rows;
}
const sendDownload = (res, type, ascii, name, buf) => {
  res.setHeader("Content-Type", type);
  res.setHeader("Content-Disposition", `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`);
  res.setHeader("Cache-Control", "no-store");
  res.send(buf);
};

// 导出明细：一个 Excel，照片嵌在表格里，PDF 写文件名
router.post("/export", A.authRequired, approvalViewRequired, async (req, res, next) => {
  try {
    const out = await buildExport(exportRows(req), settings.get("company_name"));
    sendDownload(res, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "baoxiao.xlsx", out.filename, out.buffer);
  } catch (e) { next(e); }
});

// 下载发票原件：一个 zip，每人一个文件夹，文件名「日期_类别_金额元_序号.pdf」
router.post("/export-files", A.authRequired, approvalViewRequired, async (req, res, next) => {
  try {
    const rows = exportRows(req);
    const zip = new JSZip();
    let n = 0;
    for (const r of rows) {
      const folder = zip.folder(String(r.user_name).replace(/[\\/:*?"<>|]/g, "_") || "报销人");
      filesOf(r).forEach((f, i) => {
        const p = path.join(claimDir(r.id), f.id);
        if (!fs.existsSync(p)) return;
        const cat = catText(r).replace(/[\\/:*?"<>|]/g, "_");
        folder.file(`${r.spent_on}_${cat}_${(r.amount_cents / 100).toFixed(2)}元_${i + 1}${path.extname(f.id)}`, fs.readFileSync(p));
        n++;
      });
    }
    if (!n) throw bad("这些单子都没有附发票文件");
    const buf = await zip.generateAsync({ type: "nodebuffer", compression: "STORE" });
    const company = settings.get("company_name");
    sendDownload(res, "application/zip", "invoices.zip", `发票原件${company ? "_" + company : ""}_${rows.length}笔.zip`, buf);
  } catch (e) { next(e); }
});

// 确认已报销：items 是统计页上显示的 [{id, version}]。任何一笔对不上（被改过、被驳回、已被别人报销）就整批拒绝
router.post("/settle", A.authRequired, approverRequired, (req, res) => {
  const me = req.user;
  const items = Array.isArray((req.body || {}).items) ? req.body.items.slice(0, 5000) : [];
  const ids = idList(items.map((it) => it && it.id));
  if (!ids.length) throw bad("没有选中要报销的单子");
  const rows = db.prepare(`SELECT * FROM claims WHERE id IN (${inList(ids)})`).all(...ids);
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const it of items) {
    const r = byId.get(String(it && it.id));
    if (!r || !settleable(r) || Number(it.version) !== versionOf(r)) {
      throw bad("有单子刚被修改、驳回或已被别人确认报销，请刷新后再确认", 409);
    }
  }
  const cents = rows.reduce((s, r) => s + r.amount_cents, 0);
  const byUser = new Map();
  for (const r of rows) {
    const p = byUser.get(r.user_id) || { name: r.user_name, count: 0, cents: 0 };
    p.count++; p.cents += r.amount_cents;
    byUser.set(r.user_id, p);
  }
  const sid = uid();
  const now = Date.now();
  tx(() => {
    for (const r of rows) {
      db.prepare("UPDATE claims SET status='settled', settled_at=?, settlement_id=?, updated_at=? WHERE id=?").run(now, sid, nextVersion(r), r.id);
    }
    db.prepare("INSERT INTO settlements(id,settled_by,settled_by_name,payees,claim_count,amount_cents,created_at) VALUES(?,?,?,?,?,?,?)")
      .run(sid, me.id, me.name, [...byUser.values()].map((p) => p.name).join("、").slice(0, 1000), rows.length, cents, now);
  });
  for (const [userId, p] of byUser) {
    if (userId !== me.id) notify([userId], `你的 ${p.count} 笔报销共 ${money(p.cents)} 已报销（${me.name}）`, null);
  }
  res.json({ id: sid, count: rows.length, amount: cents, files: rows.reduce((s, r) => s + filesOf(r).length, 0) });
});

router.get("/settlements", A.authRequired, approvalViewRequired, (req, res) => {
  const rows = db.prepare(`SELECT s.*, (SELECT COUNT(*) FROM claims c WHERE c.settlement_id = s.id) kept
    FROM settlements s ORDER BY s.created_at DESC LIMIT 30`).all();
  res.json({
    list: rows.map((r) => ({ id: r.id, by: r.settled_by_name, payees: r.payees, count: r.claim_count, amount: r.amount_cents,
      createdAt: r.created_at, kept: r.kept }))
  });
});

function getSettlement(id) {
  const s = db.prepare("SELECT * FROM settlements WHERE id = ?").get(String(id || ""));
  if (!s) throw bad("结清记录不存在", 404);
  return s;
}
const keptIds = (s) => db.prepare("SELECT id FROM claims WHERE settlement_id=? AND status='settled'").all(s.id).map((r) => r.id);

router.post("/settlements/:id/purge", A.authRequired, approverRequired, (req, res) => {
  const ids = keptIds(getSettlement(req.params.id));
  tx(() => removeClaims(ids));
  removeClaimFiles(ids);
  res.json({ count: ids.length });
});

router.delete("/settlements/:id", A.authRequired, approverRequired, (req, res) => {
  const s = getSettlement(req.params.id);
  const ids = keptIds(s);
  tx(() => {
    removeClaims(ids);
    db.prepare("DELETE FROM settlements WHERE id = ?").run(s.id);
  });
  removeClaimFiles(ids);
  res.json({ count: ids.length });
});

/* ---------------- 发票文件 ---------------- */
// 不走 authRequired：<img src> 和小程序 wx.downloadFile 带不上登录头，靠 claimPublic 里签发的限时签名鉴权
router.get("/files/:claimId/:fileId", (req, res) => {
  const { claimId, fileId } = req.params;
  if (!/^[A-Za-z0-9_-]+$/.test(claimId) || !FILE_ID_RE.test(fileId)) throw bad("文件不存在", 404);
  if (!A.verifyFileSig(claimId, fileId, req.query.exp, req.query.sig)) throw bad("链接已过期，请刷新页面", 403);
  const abs = path.join(claimDir(claimId), fileId);
  if (!fs.existsSync(abs)) throw bad("文件不存在（可能已删除）", 404);
  res.setHeader("Cache-Control", "private, max-age=43200");
  res.setHeader("X-Content-Type-Options", "nosniff");
  // 图片直接打开时放进沙箱（防止伪装成图片的内容在本站执行脚本）；PDF 不能加，加了浏览器自带的 PDF 查看器打不开
  if (!fileId.endsWith(".pdf")) res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self'");
  res.sendFile(abs);
});

/* ---------------- 通知 ---------------- */
router.get("/notifications", A.authRequired, (req, res) => {
  const rows = db.prepare("SELECT * FROM notifications WHERE user_id=? ORDER BY created_at DESC LIMIT 60").all(req.user.id);
  res.json({ list: rows.map((n) => ({ id: n.id, text: n.text, claimId: n.claim_id, createdAt: n.created_at, read: !!n.read_at })) });
});
router.post("/notifications/read-all", A.authRequired, (req, res) => {
  db.prepare("UPDATE notifications SET read_at=? WHERE user_id=? AND read_at IS NULL").run(Date.now(), req.user.id);
  res.json({ ok: true });
});
router.post("/notifications/:id/read", A.authRequired, (req, res) => {
  db.prepare("UPDATE notifications SET read_at=? WHERE id=? AND user_id=? AND read_at IS NULL").run(Date.now(), req.params.id, req.user.id);
  res.json({ ok: true });
});

module.exports = router;
module.exports.CATEGORIES = CATEGORIES;
module.exports.sniff = sniff;
