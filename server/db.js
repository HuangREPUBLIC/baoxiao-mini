"use strict";
/**
 * 数据层：Node 内置的 node:sqlite，不需要另装数据库服务。
 *
 * - 数据都在 DATA_DIR/baoxiao.db（启动时自动建表）。
 * - 员工账号：users 表。角色 superadmin（超级管理员，部署时用 `npm run create-admin` 建）/
 *   admin（管理员）/ employee（员工）。审批人不是角色，是管理员从员工里任命的（最多两个，存 settings.approver_ids）。
 * - 微信绑定：users.openid。管理员加人后给员工一个 6 位绑定码（只存哈希，7 天有效，用一次作废），
 *   员工在小程序里填手机号 + 绑定码，后端把他的 openid 记到这一行；以后打开小程序靠 openid 自动登录。
 * - 发票文件存磁盘 DATA_DIR/bx_files/<报销单id>/<文件id>.<后缀>，库里只记文件清单。
 *   选完就先传到 bx_tmp（uploads 表记着是谁传的），提交报销时才挪进报销单目录；一天没被认领就清掉。
 * - 测试环境（NODE_ENV=test）：直接种几个测试账号。
 */
const { DatabaseSync } = require("node:sqlite");
const bcrypt = require("bcryptjs");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DATA_DIR = process.env.DATA_DIR || path.resolve(__dirname, "..", "data");
const FILE_DIR = path.join(DATA_DIR, "bx_files");
const TMP_DIR = path.join(DATA_DIR, "bx_tmp");
for (const d of [FILE_DIR, TMP_DIR]) fs.mkdirSync(d, { recursive: true });

const uid = () => crypto.randomBytes(9).toString("base64url");

const db = new DatabaseSync(path.join(DATA_DIR, "baoxiao.db"));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  -- amount_cents 用整数「分」存金额，避免浮点误差；spent_on 存 "YYYY-MM-DD"，不受时区影响。
  -- category 是 车费 / 餐费 / 其他，选「其他」时 category_note 必填（具体是什么费用）。
  -- files 是 JSON 数组 [{id, name, type, size}]。user_name/approver_name 是当时的姓名快照，人删了照样显示得出名字。
  -- status：pending 待审批 / approved 已通过 / rejected 已驳回 / settled 已报销（选择了保留记录）
  -- updated_at 是版本号：修改、审批、驳回、报销都会变；审批和报销时拿它核对"你看到的就是现在的"。
  CREATE TABLE IF NOT EXISTS claims (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    user_name TEXT NOT NULL,
    approver_id TEXT NOT NULL DEFAULT '',
    approver_name TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL,
    category_note TEXT NOT NULL DEFAULT '',
    amount_cents INTEGER NOT NULL,
    spent_on TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    files TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'pending',
    reject_reason TEXT,
    created_at INTEGER NOT NULL,
    decided_at INTEGER,
    updated_at INTEGER,
    settled_at INTEGER,
    settlement_id TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_claims_user ON claims(user_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_claims_status ON claims(status);
  CREATE INDEX IF NOT EXISTS idx_claims_settlement ON claims(settlement_id);

  -- 结清记录：一次「已报销」一行（谁确认的、给谁、几笔、多少钱）。记录删掉之后也留着这一行
  CREATE TABLE IF NOT EXISTS settlements (
    id TEXT PRIMARY KEY,
    settled_by TEXT NOT NULL,
    settled_by_name TEXT NOT NULL,
    payees TEXT NOT NULL,
    claim_count INTEGER NOT NULL,
    amount_cents INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    claim_id TEXT,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    read_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, created_at);

  -- 已上传、还没挂到报销单上的发票文件（文件在 bx_tmp/<id>）
  CREATE TABLE IF NOT EXISTS uploads (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

  -- 系统设置：approver_ids（JSON 数组，最多两个）、company_name、logo（文件名）
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    openid TEXT,
    bind_code_hash TEXT,
    bind_code_exp INTEGER,
    token_ver INTEGER NOT NULL DEFAULT 0   -- 加一就让这个人所有已登录的设备（网页 + 小程序）立刻失效
  );
  CREATE INDEX IF NOT EXISTS idx_users_phone ON users(phone);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_users_openid ON users(openid) WHERE openid IS NOT NULL;
`);

// 报销单上的发票清单（files 列是 JSON），接口和导出共用
const filesOf = (r) => { try { return JSON.parse(r.files || "[]"); } catch (e) { return []; } };

// 事务包一层：出错回滚，报销（改多条单子+写结清记录）要么全成功要么全不动
function tx(fn) {
  db.exec("BEGIN");
  try { const r = fn(); db.exec("COMMIT"); return r; }
  catch (e) { db.exec("ROLLBACK"); throw e; }
}

const settings = {
  get: (k) => { const r = db.prepare("SELECT value FROM settings WHERE key = ?").get(k); return r ? r.value : ""; },
  set: (k, v) => db.prepare("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(k, String(v == null ? "" : v))
};

/* ================= 员工账号 ================= */
const insertUser = (u) => db.prepare("INSERT OR IGNORE INTO users(id,name,phone,password_hash,role,deleted,created_at) VALUES(?,?,?,?,?,?,?)")
  .run(u.id, u.name, u.phone, u.password_hash, u.role, u.deleted, u.created_at);

if (process.env.NODE_ENV === "test" && db.prepare("SELECT COUNT(*) c FROM users").get().c === 0) {
  const hash = bcrypt.hashSync("123456", 4);
  for (const [id, name, phone, role, deleted] of [
    ["u_super", "超管", "13800000000", "superadmin", 0],
    ["u_admin", "管理员甲", "13800000004", "admin", 0],
    ["u_zhang", "张三", "13800000001", "employee", 0],
    ["u_li", "李四", "13800000002", "employee", 0],
    ["u_wang", "王五", "13800000003", "employee", 0],
    ["u_gone", "已离职", "13800000009", "employee", 1]
  ]) insertUser({ id, name, phone, password_hash: hash, role, deleted, created_at: Date.now() });
} else if (db.prepare("SELECT COUNT(*) c FROM users WHERE deleted = 0").get().c === 0) {
  console.log("[提示] 系统里还没有任何账号，请先运行：npm run create-admin -- 姓名 手机号 密码");
}

const users = {
  byId: (id) => db.prepare("SELECT * FROM users WHERE id = ?").get(String(id || "")),
  byPhone: (phone) => db.prepare("SELECT * FROM users WHERE phone = ? AND deleted = 0").get(String(phone || "").trim()),
  byOpenid: (openid) => db.prepare("SELECT * FROM users WHERE openid = ? AND deleted = 0").get(String(openid || "")),
  active: () => db.prepare("SELECT * FROM users WHERE deleted = 0 ORDER BY created_at").all(),
  create: ({ name, phone, password_hash, role }) => {
    const id = uid();
    insertUser({ id, name, phone, password_hash, role, deleted: 0, created_at: Date.now() });
    return users.byId(id);
  },
  // 编辑员工：改资料、改角色，密码留空就是不改
  update: (id, { name, phone, role, password_hash }) => {
    db.prepare("UPDATE users SET name=?, phone=?, role=?, password_hash=COALESCE(?, password_hash) WHERE id=?")
      .run(name, phone, role, password_hash || null, id);
    return users.byId(id);
  },
  // 删除员工：不是真删行，标记离职（报销记录上照样显示得出名字），顺带解绑微信、作废绑定码
  remove: (id) => {
    db.prepare("UPDATE users SET deleted = 1, openid = NULL, bind_code_hash = NULL, bind_code_exp = NULL WHERE id = ?").run(id);
    return users.byId(id);
  },
  setPassword: (id, password_hash) => db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(password_hash, id),
  setBindCode: (id, hash, exp) => db.prepare("UPDATE users SET bind_code_hash = ?, bind_code_exp = ? WHERE id = ?").run(hash, exp, id),
  // 绑定微信：同时作废绑定码（一个码只能用一次）
  bindOpenid: (id, openid) => db.prepare("UPDATE users SET openid = ?, bind_code_hash = NULL, bind_code_exp = NULL WHERE id = ?").run(openid, id),
  // 解绑微信：顺带让他所有已登录的设备失效（丢了手机时，旧手机上的小程序立刻退出）
  unbind: (id) => db.prepare("UPDATE users SET openid = NULL, token_ver = token_ver + 1 WHERE id = ?").run(id)
};

/* ================= 定期清理 =================
 * 通知只是提醒：已读的留 30 天，未读的最多留 90 天。传上来却没提交的临时文件超过 1 天就删。 */
function cleanup() {
  const day = 86400000, now = Date.now();
  db.prepare("DELETE FROM notifications WHERE (read_at IS NOT NULL AND created_at < ?) OR created_at < ?")
    .run(now - 30 * day, now - 90 * day);
  db.prepare("DELETE FROM uploads WHERE created_at < ?").run(now - day);
  for (const f of fs.readdirSync(TMP_DIR)) {
    const p = path.join(TMP_DIR, f);
    try { if (fs.statSync(p).mtimeMs < now - day) fs.rmSync(p, { recursive: true, force: true }); } catch (e) { }
  }
}
cleanup();
setInterval(cleanup, 6 * 3600 * 1000).unref();

module.exports = { db, tx, uid, users, settings, filesOf, DATA_DIR, FILE_DIR, TMP_DIR };
