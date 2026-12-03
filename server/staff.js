"use strict";
/**
 * 员工管理（超级管理员 + 管理员），在网页「我的 → 员工管理」。
 *
 * - 新增员工：填姓名、手机号、角色。初始登录密码 123456（电脑网页用；员工自己登录后可以改），
 *   同时生成一个 6 位微信绑定码（7 天有效，只显示这一次），把码发给员工，他在小程序里填手机号 + 码就绑上了。
 * - 码过期了 / 忘了：「重新生成绑定码」，旧码立刻作废。
 * - 员工换手机号/换微信：「解绑微信」，再生成新码让他重新绑。
 * - 删除 = 标记离职：不能再登录，微信绑定一起解除；他提交过的报销记录还留着。
 * - 权限：只有超级管理员能加/改/删管理员；管理员只能管员工。超级管理员账号谁都删不了，也不能删自己。
 */
const express = require("express");
const crypto = require("crypto");
const { users } = require("./db");
const A = require("./auth");

const router = express.Router();

const bad = (msg, status) => Object.assign(new Error(msg), { status: status || 400 });
const PHONE_RE = /^1[3-9]\d{9}$/;
const DEFAULT_PASSWORD = "123456";
const BIND_TTL = 7 * 86400000;

const adminRequired = (req, res, next) => A.isAdmin(req.user) ? next() : res.status(403).json({ error: "只有管理员可以管理员工" });

const staffPublic = (u) => ({ id: u.id, name: u.name, phone: u.phone, role: u.role, roleLabel: A.roleLabel(u),
  wxBound: !!u.openid, bindCodeExp: u.bind_code_hash && u.bind_code_exp > Date.now() ? u.bind_code_exp : null });

// 能不能改这个人：超级管理员能改所有人（除了别的超级管理员）；管理员只能改员工
const canManage = (me, t) => t.role === "superadmin" ? me.id === t.id : t.role === "admin" ? A.isSuper(me) : true;

function target(req) {
  const t = users.byId(req.params.id);
  if (!t || t.deleted) throw bad("这个员工不存在", 404);
  if (!canManage(req.user, t)) throw bad("只有超级管理员能修改管理员账号", 403);
  return t;
}

function parseBody(req, t) {
  const b = req.body || {};
  const name = String(b.name || "").trim().slice(0, 40);
  const phone = String(b.phone || "").trim();
  // 超级管理员改自己时角色不变；其余情况只能选 admin / employee，而且只有超级管理员能选 admin
  const role = t && t.role === "superadmin" ? "superadmin" : String(b.role || "employee");
  if (!name) throw bad("请填写姓名");
  if (!PHONE_RE.test(phone)) throw bad("手机号格式不对");
  if (role !== "superadmin" && !["admin", "employee"].includes(role)) throw bad("角色不对");
  if (role === "admin" && !(t && t.role === "admin") && !A.isSuper(req.user)) throw bad("只有超级管理员能设置管理员");
  const dup = users.byPhone(phone);
  if (dup && (!t || dup.id !== t.id)) throw bad("这个手机号已经是别的员工了");
  return { name, phone, role };
}

function newBindCode(u) {
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  const exp = Date.now() + BIND_TTL;
  users.setBindCode(u.id, A.hashBindCode(code), exp);
  return { code, expiresAt: exp };
}

router.get("/staff", A.authRequired, adminRequired, (req, res) => {
  res.json({
    list: users.active().map((u) => Object.assign(staffPublic(u), { canEdit: canManage(req.user, u) })),
    canSetAdmin: A.isSuper(req.user)
  });
});

router.post("/staff", A.authRequired, adminRequired, (req, res) => {
  const f = parseBody(req, null);
  const u = users.create(Object.assign(f, { password_hash: A.hashPassword(DEFAULT_PASSWORD) }));
  const bind = newBindCode(u);
  res.json({ user: staffPublic(users.byId(u.id)), bindCode: bind.code, bindCodeExp: bind.expiresAt });
});

router.put("/staff/:id", A.authRequired, adminRequired, (req, res) => {
  const t = target(req);
  const f = parseBody(req, t);
  const password = String((req.body || {}).password || "");
  if (password && password.length < 6) throw bad("密码至少 6 位");
  const u = users.update(t.id, Object.assign(f, { password_hash: password ? A.hashPassword(password) : null }));
  res.json({ user: staffPublic(u) });
});

router.delete("/staff/:id", A.authRequired, adminRequired, (req, res) => {
  const t = target(req);
  if (t.id === req.user.id) throw bad("不能删除自己");
  if (t.role === "superadmin") throw bad("超级管理员不能删除");
  res.json({ user: staffPublic(users.remove(t.id)) });
});

// 重新生成绑定码（旧码作废）。码只在这里返回一次
router.post("/staff/:id/bind-code", A.authRequired, adminRequired, (req, res) => {
  const t = target(req);
  const bind = newBindCode(t);
  res.json({ code: bind.code, expiresAt: bind.expiresAt, wxBound: !!t.openid });
});

// 解绑微信：这个微信下次打开小程序要重新绑定；他所有已登录的设备（网页、小程序）立刻退出
router.post("/staff/:id/unbind", A.authRequired, adminRequired, (req, res) => {
  const t = target(req);
  users.unbind(t.id);
  res.json({ user: staffPublic(users.byId(t.id)) });
});

module.exports = router;
