"use strict";
/**
 * 建两个测试账号，方便自己先试用（正式上线前到「员工管理」里删掉）：
 *
 *   npm run demo
 *
 *   手机号 1：测试管理员（超级管理员）  手机号 2：测试员工（普通员工）  网页密码都是 123456
 *
 * 每次运行都会把这两个账号的密码重置成 123456，并打印新的小程序绑定码（7 天有效）。
 * 已经有正式的超级管理员时，账号 1 就建成普通管理员（超级管理员只能有一个）。
 */
const crypto = require("crypto");
const { users, db } = require("../server/db");
const A = require("../server/auth");

const hash = A.hashPassword("123456");
const hasSuper = db.prepare("SELECT 1 FROM users WHERE role = 'superadmin' AND deleted = 0 AND phone <> '1'").get();
const accounts = [
  { phone: "1", name: "测试管理员", role: hasSuper ? "admin" : "superadmin" },
  { phone: "2", name: "测试员工", role: "employee" }
];

for (const a of accounts) {
  let u = users.byPhone(a.phone);
  if (u) {
    users.update(u.id, { name: u.name, phone: u.phone, role: a.role, password_hash: hash });
  } else {
    u = users.create(Object.assign({ password_hash: hash }, a));
  }
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  users.setBindCode(u.id, A.hashBindCode(code), Date.now() + 7 * 86400000);
  console.log(`${A.ROLE_LABEL[a.role]}  手机号 ${a.phone}  网页密码 123456  小程序绑定码 ${code}`);
}
console.log("\n上线前记得在「员工管理」里删掉这两个测试账号。");
process.exit(0);
