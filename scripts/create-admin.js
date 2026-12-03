"use strict";
/**
 * 建超级管理员（部署后第一次用），或者超级管理员忘了密码时重设。
 *
 *   npm run create-admin -- 姓名 手机号 密码
 *
 * - 还没有超级管理员：新建一个。
 * - 已经有了，手机号就是他的：把密码改成新的（忘密码时用）。
 * - 已经有了，手机号不是他的：拒绝（超级管理员只能有一个；要换人，先用旧账号登录后在员工管理里处理）。
 * 跟服务用同一个 .env（DATA_DIR），所以要在仓库目录里运行。
 */
const { users, db } = require("../server/db");
const bcrypt = require("bcryptjs");

const [name, phone, password] = process.argv.slice(2);
if (!name || !/^1[3-9]\d{9}$/.test(phone || "") || !password || password.length < 6) {
  console.error("用法：npm run create-admin -- 姓名 手机号 密码（手机号 11 位，密码至少 6 位）");
  process.exit(1);
}
const hash = bcrypt.hashSync(password, 10);
const cur = db.prepare("SELECT * FROM users WHERE role = 'superadmin' AND deleted = 0").get();
if (cur) {
  if (cur.phone !== phone) {
    console.error(`已经有超级管理员了（${cur.name} ${cur.phone}），不能再建第二个`);
    process.exit(1);
  }
  users.setPassword(cur.id, hash);
  console.log(`已重设超级管理员 ${cur.name} 的密码`);
} else {
  if (users.byPhone(phone)) {
    console.error("这个手机号已经是别的员工了");
    process.exit(1);
  }
  const u = users.create({ name: name.slice(0, 40), phone, password_hash: hash, role: "superadmin" });
  console.log(`已创建超级管理员 ${u.name}（${u.phone}），用这个手机号和密码在电脑网页上登录`);
}
process.exit(0);
