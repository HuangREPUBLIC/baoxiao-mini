"use strict";
/**
 * 登录鉴权。本服务自己签发/校验 JWT（密钥存 DATA_DIR/.jwt_secret，或用 .env 的 JWT_SECRET 固定）。
 * 电脑网页用「手机号 + 密码」登录，小程序用微信 openid 自动登录（见 wx.js / routes.js），拿到的是同一种 token。
 * token 不过期：只有主动退出、账号被删、或被管理员解绑微信（token_ver 加一，所有设备立刻失效）才需要重新登录。
 *
 * 角色：superadmin（超级管理员）/ admin（管理员）/ employee（员工）。
 * 审批人：管理员从在职员工里任命，最多两个（settings.approver_ids），两人任意一个批了就算数。
 *   还没任命（或任命的人都离职了）时，管理员们暂时兼任，不会出现「没人能批」的空档。
 *   任命之后管理员只能看审批和统计，不能操作（除非他自己也被任命为审批人）。
 */
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { users, settings, DATA_DIR } = require("./db");

function loadSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  const p = path.join(DATA_DIR, ".jwt_secret");
  try { return fs.readFileSync(p, "utf8"); }
  catch (e) {
    const s = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(p, s, { mode: 0o600 });
    return s;
  }
}
const SECRET = loadSecret();

// 查无此人时也拿一个假哈希跑一遍 bcrypt，响应时间跟"密码错"一样，没法靠计时试出哪些手机号是员工
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(12).toString("hex"), 10);
const verifyPassword = (pw, hash) => bcrypt.compare(String(pw), hash || DUMMY_HASH);
const hashPassword = (pw) => bcrypt.hashSync(String(pw), 10);
const signToken = (user) => jwt.sign({ id: user.id, v: user.token_ver || 0 }, SECRET);
const hmac = (s) => crypto.createHmac("sha256", SECRET).update(String(s)).digest("base64url");

/* 小程序绑定用的临时票据：wx.login 换到 openid 后，没绑定的人拿到这个（10 分钟有效），
 * 再带着它来填手机号 + 绑定码。openid 只在服务端之间流转，前端拿不到、也伪造不了。 */
const signTicket = (openid) => jwt.sign({ wx: openid }, SECRET, { expiresIn: "10m" });
function verifyTicket(t) {
  try { const p = jwt.verify(String(t || ""), SECRET); return typeof p.wx === "string" ? p.wx : null; }
  catch (e) { return null; }
}

/* 绑定码：6 位数字，只存 HMAC（库被拿走也看不出码），比对用定长比较 */
const hashBindCode = (code) => hmac("bind/" + code);
function bindCodeOk(u, code) {
  if (!u || !u.bind_code_hash || !u.bind_code_exp || u.bind_code_exp < Date.now()) return false;
  const a = Buffer.from(hashBindCode(String(code || ""))), b = Buffer.from(u.bind_code_hash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const ROLE_LABEL = { superadmin: "超级管理员", admin: "管理员", employee: "员工" };
const isSuper = (u) => !!u && u.role === "superadmin";
const isAdmin = (u) => !!u && (u.role === "admin" || u.role === "superadmin");
const roleLabel = (u) => ROLE_LABEL[u && u.role] || "";

const MAX_APPROVERS = 2;
// 现在有效的审批人（在职的），最多两个
function approvers() {
  let ids = [];
  try { ids = JSON.parse(settings.get("approver_ids") || "[]"); } catch (e) { }
  return ids.map((id) => users.byId(id)).filter((u) => u && !u.deleted).slice(0, MAX_APPROVERS);
}
const setApprovers = (ids) => settings.set("approver_ids", JSON.stringify(ids.slice(0, MAX_APPROVERS)));
// 能审批的人：任命了就是那一两个人；一个都没任命时管理员们兼任
function approverUsers() {
  const a = approvers();
  return a.length ? a : users.active().filter(isAdmin);
}
const isApprover = (u) => !!u && approverUsers().some((x) => x.id === u.id);
// 审批页/统计页：审批人（能操作）+ 管理员（只读，除非自己也是审批人）
const canViewApprovals = (u) => isApprover(u) || isAdmin(u);

const userPublic = (u) => ({ id: u.id, name: u.name, phone: u.phone, role: u.role,
  roleLabel: roleLabel(u), isAdmin: isAdmin(u), isSuper: isSuper(u), isApprover: isApprover(u), wxBound: !!u.openid });

function authRequired(req, res, next) {
  const h = req.headers.authorization || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : null;
  if (!token) return res.status(401).json({ error: "未登录" });
  let payload;
  try { payload = jwt.verify(token, SECRET); }
  catch (e) { return res.status(401).json({ error: "登录已失效，请重新登录" }); }
  const u = users.byId(payload.id);
  if (!u || u.deleted) return res.status(401).json({ error: "账号不存在或已被删除" });
  if ((payload.v || 0) !== (u.token_ver || 0)) return res.status(401).json({ error: "登录已失效，请重新登录" });
  req.user = u;
  next();
}

/* 发票文件链接签名：<img src>、小程序 wx.downloadFile 都带不上 Authorization 头，所以接口返回带签名的地址，
 * 只有有权看这张报销单的人才拿得到。过期时间取整到 6 小时的边界，同一时段地址不变，缓存才能命中。 */
const URL_WINDOW = 6 * 3600 * 1000, URL_TTL = 12 * 3600 * 1000;
const sigOf = (claimId, fileId, exp) => hmac(`file/${claimId}/${fileId}/${exp}`).slice(0, 32);
function signedFileUrl(claimId, fileId) {
  const exp = Math.ceil((Date.now() + URL_TTL) / URL_WINDOW) * URL_WINDOW;
  return `/api/files/${claimId}/${fileId}?exp=${exp}&sig=${sigOf(claimId, fileId, exp)}`;
}
function verifyFileSig(claimId, fileId, exp, sig) {
  const e = Number(exp);
  if (!Number.isFinite(e) || e < Date.now() || typeof sig !== "string") return false;
  const want = Buffer.from(sigOf(claimId, fileId, e));
  const got = Buffer.from(sig);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

module.exports = {
  verifyPassword, hashPassword, signToken, signTicket, verifyTicket, hashBindCode, bindCodeOk,
  userPublic, authRequired, roleLabel, ROLE_LABEL, isAdmin, isSuper, isApprover, canViewApprovals,
  approvers, setApprovers, approverUsers, MAX_APPROVERS, signedFileUrl, verifyFileSig
};
