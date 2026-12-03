"use strict";
/**
 * 测试入口：npm test
 * 用临时数据目录 + 随机端口启动服务端（NODE_ENV=test：种测试账号、微信接口走模拟），
 * 把「绑定微信 → 提交 → 审批 → 统计 → 导出 → 确认已报销 → 删除记录」整条流程和权限边界都走一遍，最后自动清理。
 * 测试账号（密码都是 123456）：超管(superadmin) 管理员甲(admin) 张三 李四 王五(employee) 已离职(deleted)
 * 模拟微信：wx.login 的 code 写成 "mock:<openid>"；发出的订阅消息 / 群消息记在 DATA_DIR/wx-mock.jsonl
 */
const { spawn } = require("child_process");
const assert = require("assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const ExcelJS = require("exceljs");
const JSZip = require("jszip");

const PORT = 3950 + Math.floor(Math.random() * 40);
const BASE = `http://localhost:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "baoxiao-test-"));

const env = Object.assign({}, process.env, { NODE_ENV: "test", PORT: String(PORT), DATA_DIR });
for (const k of ["WX_APPID", "WX_SECRET", "WECOM_WEBHOOK", "JWT_SECRET"]) delete env[k];
const server = spawn(process.execPath, [path.join(__dirname, "..", "server", "index.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
let serverLog = "";
server.stdout.on("data", (d) => { serverLog += d; });
server.stderr.on("data", (d) => { serverLog += d; });

function cleanup() {
  try { server.kill(); } catch (e) { }
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch (e) { }
}
process.on("exit", cleanup);
process.on("SIGINT", () => { cleanup(); process.exit(1); });

async function waitForServer(ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { await fetch(BASE + "/"); return; } catch (e) { }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("服务没起来：\n" + serverLog);
}

async function call(method, p, opts = {}) {
  const headers = {};
  if (opts.token) headers.Authorization = "Bearer " + opts.token;
  let body;
  if (opts.json !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(opts.json); }
  else if (opts.form) body = opts.form;
  const r = await fetch(BASE + p, { method, headers, body });
  const ct = r.headers.get("content-type") || "";
  const data = ct.includes("json") ? await r.json() : Buffer.from(await r.arrayBuffer());
  return { status: r.status, data, headers: r.headers };
}
const api = (method, p, opts) => call(method, "/api" + p, opts);

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==", "base64");
const PDF = Buffer.from("%PDF-1.4\n% fake invoice\n1 0 obj\n<<>>\nendobj\n");
function upload(token, data, name, type, extra) {
  const fd = new FormData();
  fd.append("file", new Blob([data], { type: type || "" }), name);
  for (const [k, v] of Object.entries(extra || {})) fd.append(k, v);
  return api("POST", "/upload", { token, form: fd });
}
async function fileIds(token, files) {
  const ids = [];
  for (const f of files) {
    const r = await upload(token, f[0], f[1], f[2]);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    ids.push(r.data.id);
  }
  return ids;
}
const wxSent = () => { try { return fs.readFileSync(path.join(DATA_DIR, "wx-mock.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(JSON.parse); } catch (e) { return []; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const T = {};

test("网页登录：密码错、离职账号都拒绝；正确账号拿到 token", async () => {
  assert.equal((await api("POST", "/login", { json: { phone: "13800000001", password: "wrong" } })).status, 400);
  assert.equal((await api("POST", "/login", { json: { phone: "13800000009", password: "123456" } })).status, 400);
  for (const [key, phone] of [["sup", "13800000000"], ["admin", "13800000004"], ["zhang", "13800000001"], ["li", "13800000002"], ["wang", "13800000003"]]) {
    const r = await api("POST", "/login", { json: { phone, password: "123456" } });
    assert.equal(r.status, 200, key + " 登录失败");
    T[key] = r.data.token;
  }
  assert.equal((await api("GET", "/me")).status, 401);
});

test("/me：没任命审批人时管理员兼任；员工看不到审批/统计；类别只有车费、餐费、其他", async () => {
  const a = (await api("GET", "/me", { token: T.admin })).data;
  assert.equal(a.canView, true); assert.equal(a.canAct, true);
  assert.equal(a.user.roleLabel, "管理员");
  assert.deepEqual(a.categories, ["车费", "餐费", "其他"]);
  const z = (await api("GET", "/me", { token: T.zhang })).data;
  assert.equal(z.canView, false); assert.equal(z.canAct, false);
  for (const p of ["/claims/approvals", "/stats", "/settlements", "/staff", "/approvers"]) {
    assert.equal((await api("GET", p, { token: T.zhang })).status, 403, p);
  }
});

test("公司名称和 logo：默认留空，管理员填；员工改不了；logo 只收图片", async () => {
  let p = (await api("GET", "/settings/public")).data;
  assert.equal(p.name, ""); assert.equal(p.logoUrl, "");
  assert.equal((await api("PUT", "/settings", { token: T.zhang, json: { companyName: "X" } })).status, 403);
  assert.equal((await api("PUT", "/settings", { token: T.admin, json: { companyName: "  测试科技有限公司 " } })).data.name, "测试科技有限公司");
  const bad = new FormData(); bad.append("file", new Blob([PDF]), "a.pdf");
  assert.equal((await api("POST", "/settings/logo", { token: T.admin, form: bad })).status, 400);
  const fd = new FormData(); fd.append("file", new Blob([PNG]), "logo.png");
  p = (await api("POST", "/settings/logo", { token: T.admin, form: fd })).data;
  assert.match(p.logoUrl, /^\/api\/logo\?v=/);
  const img = await call("GET", p.logoUrl);
  assert.equal(img.status, 200); assert.deepEqual(img.data, PNG);
  assert.equal((await api("DELETE", "/settings/logo", { token: T.admin })).data.logoUrl, "");
  assert.equal((await api("GET", "/logo")).status, 404);
});

test("员工管理：管理员加员工拿到 6 位绑定码；只有超管能设管理员；手机号查重；删除超管不行", async () => {
  assert.equal((await api("POST", "/staff", { token: T.admin, json: { name: "赵六", phone: "123", role: "employee" } })).status, 400);
  assert.equal((await api("POST", "/staff", { token: T.admin, json: { name: "新管理", phone: "13900000001", role: "admin" } })).status, 400, "管理员不能设管理员");
  assert.equal((await api("POST", "/staff", { token: T.admin, json: { name: "重复", phone: "13800000001" } })).status, 400, "手机号重复");
  const r = await api("POST", "/staff", { token: T.admin, json: { name: "赵六", phone: "13900000006" } });
  assert.equal(r.status, 200);
  assert.match(r.data.bindCode, /^\d{6}$/);
  assert.equal(r.data.user.role, "employee");
  assert.equal(r.data.user.wxBound, false);
  assert.ok(r.data.user.bindCodeExp > Date.now());
  T.zhaoId = r.data.user.id; T.zhaoCode = r.data.bindCode;
  assert.equal((await api("POST", "/login", { json: { phone: "13900000006", password: "123456" } })).status, 200, "网页初始密码 123456");
  const s = await api("POST", "/staff", { token: T.sup, json: { name: "新管理", phone: "13900000001", role: "admin" } });
  assert.equal(s.data.user.role, "admin");
  assert.equal((await api("PUT", "/staff/" + s.data.user.id, { token: T.admin, json: { name: "改", phone: "13900000001", role: "admin" } })).status, 403, "管理员改不了别的管理员");
  assert.equal((await api("DELETE", "/staff/u_super", { token: T.admin })).status, 403);
  assert.equal((await api("DELETE", "/staff/u_super", { token: T.sup })).status, 400, "不能删自己");
  assert.equal((await api("DELETE", "/staff/" + s.data.user.id, { token: T.sup })).status, 200);
  const list = (await api("GET", "/staff", { token: T.admin })).data;
  assert.ok(!list.list.some((u) => u.id === s.data.user.id), "删掉的不在列表里");
  assert.equal(list.canSetAdmin, false);
});

test("小程序绑定：没绑定拿 ticket → 手机号 + 绑定码绑定 → 以后 wx.login 直接登录；码只能用一次", async () => {
  assert.equal((await api("POST", "/wx/login", { json: { code: "" } })).status, 400);
  const first = (await api("POST", "/wx/login", { json: { code: "mock:openid-zhao" } })).data;
  assert.equal(first.needBind, true); assert.ok(first.ticket);
  assert.equal((await api("POST", "/wx/bind", { json: { ticket: "假的", phone: "13900000006", code: T.zhaoCode } })).status, 401);
  const wrong = T.zhaoCode === "000000" ? "111111" : "000000";
  assert.equal((await api("POST", "/wx/bind", { json: { ticket: first.ticket, phone: "13900000006", code: wrong } })).status, 400);
  const ok = await api("POST", "/wx/bind", { json: { ticket: first.ticket, phone: "13900000006", code: T.zhaoCode } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.user.name, "赵六"); assert.equal(ok.data.user.wxBound, true);
  T.zhao = ok.data.token;
  const again = (await api("POST", "/wx/login", { json: { code: "mock:openid-zhao" } })).data;
  assert.ok(again.token); assert.equal(again.user.id, T.zhaoId);
  // 同一个码再用一次（换个微信）：不行
  const other = (await api("POST", "/wx/login", { json: { code: "mock:openid-other" } })).data;
  assert.equal((await api("POST", "/wx/bind", { json: { ticket: other.ticket, phone: "13900000006", code: T.zhaoCode } })).status, 400);
  // 王五也绑一个
  const code2 = (await api("POST", "/staff/u_wang/bind-code", { token: T.admin })).data.code;
  const t = (await api("POST", "/wx/login", { json: { code: "mock:openid-wang" } })).data;
  const w = await api("POST", "/wx/bind", { json: { ticket: t.ticket, phone: "13800000003", code: code2 } });
  assert.equal(w.status, 200);
  T.wangWx = w.data.token;
  // 已经绑了赵六的微信，拿王五的码也不能再绑别人
  const code3 = (await api("POST", "/staff/u_li/bind-code", { token: T.admin })).data.code;
  const z = await api("POST", "/wx/bind", { json: { ticket: first.ticket, phone: "13800000002", code: code3 } });
  assert.equal(z.status, 400); assert.match(z.data.error, /已经绑定了 赵六/);
});

test("小程序绑定：同一手机号绑定码连错 5 次锁住；解绑后旧 token 立刻失效，要重新绑定", async () => {
  const code = (await api("POST", "/staff/u_li/bind-code", { token: T.admin })).data.code;
  const t = (await api("POST", "/wx/login", { json: { code: "mock:openid-li" } })).data.ticket;
  const wrong = code === "123456" ? "654321" : "123456";
  for (let i = 0; i < 5; i++) assert.equal((await api("POST", "/wx/bind", { json: { ticket: t, phone: "13800000002", code: wrong } })).status, 400);
  assert.equal((await api("POST", "/wx/bind", { json: { ticket: t, phone: "13800000002", code } })).status, 429, "锁住后对的码也不行");

  assert.equal((await api("GET", "/me", { token: T.wangWx })).status, 200);
  const un = await api("POST", "/staff/u_wang/unbind", { token: T.admin });
  assert.equal(un.data.user.wxBound, false);
  assert.equal((await api("GET", "/me", { token: T.wangWx })).status, 401, "解绑后小程序 token 失效");
  assert.equal((await api("GET", "/me", { token: T.wang })).status, 401, "网页那边也一起失效");
  assert.equal((await api("POST", "/wx/login", { json: { code: "mock:openid-wang" } })).data.needBind, true);
  T.wang = (await api("POST", "/login", { json: { phone: "13800000003", password: "123456" } })).data.token;
});

test("任命审批人：最多两个，可以只设一个；被任命的人收到站内通知；管理员变只读", async () => {
  assert.equal((await api("PUT", "/approvers", { token: T.zhang, json: { userIds: ["u_li"] } })).status, 403);
  assert.equal((await api("PUT", "/approvers", { token: T.admin, json: { userIds: ["u_li", "u_wang", "u_zhang"] } })).status, 400);
  assert.equal((await api("PUT", "/approvers", { token: T.admin, json: { userIds: ["u_gone"] } })).status, 400);
  const r = await api("PUT", "/approvers", { token: T.admin, json: { userIds: ["u_li", "u_wang"] } });
  assert.deepEqual(r.data.approvers.map((x) => x.name), ["李四", "王五"]);
  assert.equal((await api("GET", "/me", { token: T.li })).data.canAct, true);
  const a = (await api("GET", "/me", { token: T.admin })).data;
  assert.equal(a.canView, true); assert.equal(a.canAct, false, "任命后管理员只能看");
  assert.ok((await api("GET", "/notifications", { token: T.li })).data.list.some((n) => /任命你为报销审批人/.test(n.text)));
});

test("提交报销：只收 PDF 和图片（看文件头，不看扩展名）；「其他」必须写说明；通知两个审批人 + 群机器人", async () => {
  assert.equal((await upload(T.zhang, Buffer.from("hello world!"), "假.pdf", "application/pdf")).status, 400, "扩展名是 pdf 但内容不是");
  assert.equal((await upload(T.zhang, Buffer.from("GIF89a......"), "a.gif", "image/gif")).status, 400, "gif 不收");
  // 小程序上传：类型是空的、文件名是临时名，真实名字放在 name 字段里
  const mp = await upload(T.zhang, PDF, "wxfile_tmp_abc", "", { name: "滴滴电子发票.pdf" });
  assert.equal(mp.status, 200, JSON.stringify(mp.data));
  assert.equal(mp.data.type, "application/pdf"); assert.equal(mp.data.name, "滴滴电子发票.pdf"); assert.match(mp.data.id, /\.pdf$/);
  const img = await upload(T.zhang, PNG, "截图.jpg", "image/jpeg");
  assert.equal(img.data.type, "image/png"); assert.equal(img.data.name, "截图.png", "后缀跟实际类型走");

  const base = { amount: "35.5", spentOn: "2026-11-03", reason: "去客户那里" };
  assert.equal((await api("POST", "/claims", { token: T.zhang, json: { ...base, category: "快递费", files: [] } })).status, 400, "类别只有三个");
  const noNote = await api("POST", "/claims", { token: T.zhang, json: { ...base, category: "其他", files: [] } });
  assert.equal(noNote.status, 400); assert.match(noNote.data.error, /写明/);
  const before = wxSent().length;
  const r = await api("POST", "/claims", { token: T.zhang, json: { ...base, category: "车费", categoryNote: "不该存", files: [mp.data.id, img.data.id] } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const c = r.data.claim;
  assert.equal(c.status, "pending"); assert.equal(c.amount, 3550); assert.equal(c.categoryNote, "");
  assert.equal(c.files.length, 2);
  T.c1 = c;
  for (const tok of [T.li, T.wang]) {
    assert.ok((await api("GET", "/notifications", { token: tok })).data.list.some((n) => n.claimId === c.id), "两个审批人都收到");
  }
  const sent = wxSent().slice(before);
  assert.ok(sent.some((m) => m.type === "wecom" && /张三 提交了报销：车费 ¥35.50/.test(m.text)), "群机器人");
  const other = await api("POST", "/claims", { token: T.zhang, json: { ...base, amount: "12", category: "其他", categoryNote: "打印资料", files: [] } });
  assert.equal(other.data.claim.categoryText, "其他（打印资料）");
  T.c2 = other.data.claim;
});

test("订阅消息：绑了微信的审批人收到「待审批」，报销人收到「审批结果」", async () => {
  const code = (await api("POST", "/staff/u_wang/bind-code", { token: T.admin })).data.code;
  const t = (await api("POST", "/wx/login", { json: { code: "mock:openid-wang2" } })).data.ticket;
  T.wang = (await api("POST", "/wx/bind", { json: { ticket: t, phone: "13800000003", code } })).data.token;
  const before = wxSent().length;
  const c = (await api("POST", "/claims", { token: T.zhao, json: { category: "餐费", amount: "88", spentOn: "2026-11-04", files: [] } })).data.claim;
  let sent = wxSent().slice(before);
  const todo = sent.find((m) => m.type === "subscribe" && m.kind === "todo");
  assert.ok(todo, "待审批"); assert.equal(todo.openid, "openid-wang2");
  assert.equal(todo.vars.amount, "88.00元"); assert.equal(todo.vars.name, "赵六");
  const r = await api("POST", `/claims/${c.id}/approve`, { token: T.wang, json: { version: c.version } });
  assert.equal(r.status, 200);
  sent = wxSent().slice(before);
  const res = sent.find((m) => m.type === "subscribe" && m.kind === "result");
  assert.ok(res, "审批结果"); assert.equal(res.openid, "openid-zhao"); assert.equal(res.vars.status, "已通过");
});

test("审批：两个审批人任意一个批了就算；拿旧版本号批会被拒；员工、只读管理员批不了", async () => {
  const c = T.c1;
  assert.equal((await api("POST", `/claims/${c.id}/approve`, { token: T.zhang, json: { version: c.version } })).status, 403);
  assert.equal((await api("POST", `/claims/${c.id}/approve`, { token: T.admin, json: { version: c.version } })).status, 403);
  const a = await api("POST", `/claims/${c.id}/approve`, { token: T.li, json: { version: c.version } });
  assert.equal(a.status, 200); assert.equal(a.data.claim.approverName, "李四");
  const b = await api("POST", `/claims/${c.id}/reject`, { token: T.wang, json: { reason: "看不清" } });
  assert.equal(b.status, 200, "另一个审批人可以改为驳回");
  assert.equal(b.data.claim.status, "rejected");
  assert.equal((await api("POST", `/claims/${c.id}/approve`, { token: T.li, json: { version: c.version } })).status, 409, "拿着旧版本号批不了");
  const fresh = (await api("GET", "/claims/" + c.id, { token: T.li })).data.claim;
  assert.equal((await api("POST", `/claims/${c.id}/approve`, { token: T.li, json: { version: fresh.version } })).status, 200);
  T.c1 = (await api("GET", "/claims/" + c.id, { token: T.zhang })).data.claim;
  assert.equal(T.c1.can.edit, false, "已通过不能改");
  assert.equal((await api("DELETE", "/claims/" + c.id, { token: T.zhang })).status, 400);
});

test("审批人自己的单：交给另一个审批人，自己批不了；只有一个审批人时自己的直接通过", async () => {
  const mine = (await api("POST", "/claims", { token: T.li, json: { category: "车费", amount: "20", spentOn: "2026-11-05", files: [] } })).data.claim;
  assert.equal(mine.status, "pending");
  assert.equal(mine.can.decide, false);
  assert.equal((await api("POST", `/claims/${mine.id}/approve`, { token: T.li, json: { version: mine.version } })).status, 403);
  assert.ok((await api("GET", "/notifications", { token: T.wang })).data.list.some((n) => n.claimId === mine.id));
  assert.ok(!(await api("GET", "/notifications", { token: T.li })).data.list.some((n) => n.claimId === mine.id));
  const batch = await api("POST", "/claims/approve-batch", { token: T.li, json: { items: [{ id: mine.id, version: mine.version }] } });
  assert.equal(batch.data.count, 0, "批量通过也跳过自己的");
  assert.equal((await api("POST", `/claims/${mine.id}/approve`, { token: T.wang, json: { version: mine.version } })).status, 200);

  await api("PUT", "/approvers", { token: T.admin, json: { userIds: ["u_li"] } });
  const solo = (await api("POST", "/claims", { token: T.li, json: { category: "餐费", amount: "5", spentOn: "2026-11-05", files: [] } })).data.claim;
  assert.equal(solo.status, "approved");
  assert.equal((await api("GET", "/me", { token: T.wang })).data.canAct, false, "取消任命后王五不是审批人了");
  await api("PUT", "/approvers", { token: T.admin, json: { userIds: ["u_li", "u_wang"] } });
});

test("发票文件：签名链接能取到原文件（PDF 不加沙箱头，图片加）；改签名被拒；别人看不到单子", async () => {
  const c = T.c1;
  const pdf = c.files.find((f) => f.type === "application/pdf");
  const r = await call("GET", pdf.url);
  assert.equal(r.status, 200); assert.deepEqual(r.data, PDF);
  assert.match(r.headers.get("content-type"), /pdf/);
  assert.equal(r.headers.get("content-security-policy"), null);
  const png = c.files.find((f) => f.type === "image/png");
  assert.match((await call("GET", png.url)).headers.get("content-security-policy"), /sandbox/);
  assert.equal((await call("GET", pdf.url.replace(/sig=[^&]+/, "sig=xxxx"))).status, 403);
  assert.equal((await api("GET", "/claims/" + c.id, { token: T.zhao })).status, 404);
});

test("修改：驳回后改成「其他」+ 说明重新提交，审批人再收到通知；文件清单必须完整", async () => {
  const c = T.c2;
  const rj = await api("POST", `/claims/${c.id}/reject`, { token: T.wang, json: { reason: "写清楚" } });
  assert.equal(rj.data.claim.rejectReason, "写清楚");
  assert.equal((await api("PUT", "/claims/" + c.id, { token: T.zhang, json: { category: "其他", categoryNote: "", amount: "12", spentOn: "2026-11-03", files: [] } })).status, 400);
  assert.equal((await api("PUT", "/claims/" + c.id, { token: T.zhang, json: { category: "其他", categoryNote: "x", amount: "12", spentOn: "2026-11-03" } })).status, 400, "没带 files");
  const ids = await fileIds(T.zhang, [[PDF, "改.pdf", "application/pdf"]]);
  const r = await api("PUT", "/claims/" + c.id, { token: T.zhang, json: { category: "其他", categoryNote: "复印费", amount: "15", spentOn: "2026-11-03", files: ids } });
  assert.equal(r.status, 200);
  assert.equal(r.data.claim.status, "pending"); assert.equal(r.data.claim.categoryText, "其他（复印费）");
  assert.ok((await api("GET", "/notifications", { token: T.li })).data.list.some((n) => /修改后重新提交了报销：其他（复印费）/.test(n.text)));
  const ok = await api("POST", `/claims/${c.id}/approve`, { token: T.li, json: { version: r.data.claim.version } });
  assert.equal(ok.status, 200);
});

test("统计 + 导出 Excel（照片嵌入、PDF 写名字、其他带说明）+ 下载发票原件 zip", async () => {
  const s = (await api("GET", "/stats?month=2026-11", { token: T.admin })).data;
  assert.ok(s.count >= 3);
  const zhang = s.people.find((p) => p.userName === "张三");
  assert.equal(zhang.amount, 3550 + 1500);
  const ids = s.people.reduce((a, p) => a.concat(p.claims.map((c) => c.id)), []);
  assert.equal((await api("POST", "/export", { token: T.zhang, json: { ids } })).status, 403);
  const x = await api("POST", "/export", { token: T.admin, json: { ids } });
  assert.equal(x.status, 200);
  assert.match(decodeURIComponent(x.headers.get("content-disposition")), /报销明细_测试科技有限公司_2026年11月/);
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(x.data);
  const ws = wb.getWorksheet("张三");
  const cells = []; ws.eachRow((row) => row.eachCell((cell) => cells.push(String(cell.value))));
  assert.ok(cells.some((v) => v === "其他（复印费）"));
  assert.ok(cells.some((v) => /PDF：滴滴电子发票\.pdf/.test(v)));
  assert.equal(ws.getImages().length, 1, "PNG 嵌进去了");

  const z = await api("POST", "/export-files", { token: T.admin, json: { ids } });
  assert.equal(z.status, 200);
  const zip = await JSZip.loadAsync(z.data);
  const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir);
  assert.ok(names.includes("张三/2026-11-03_车费_35.50元_1.pdf"), names.join(","));
  assert.ok(names.includes("张三/2026-11-03_其他（复印费）_15.00元_1.pdf"), names.join(","));
  assert.deepEqual(await zip.file("张三/2026-11-03_车费_35.50元_1.pdf").async("nodebuffer"), PDF);
});

test("已报销：只有审批人能确认；核对版本号；之后可以删记录和文件", async () => {
  const s = (await api("GET", "/stats?month=2026-11", { token: T.li })).data;
  const items = s.people.reduce((a, p) => a.concat(p.claims.map((c) => ({ id: c.id, version: c.version }))), []);
  assert.equal((await api("POST", "/settle", { token: T.admin, json: { items } })).status, 403);
  assert.equal((await api("POST", "/settle", { token: T.li, json: { items: [{ id: items[0].id, version: 1 }] } })).status, 409);
  const r = await api("POST", "/settle", { token: T.li, json: { items } });
  assert.equal(r.status, 200); assert.equal(r.data.count, items.length);
  assert.ok((await api("GET", "/notifications", { token: T.zhang })).data.list.some((n) => /已报销（李四）/.test(n.text)));
  assert.ok(fs.existsSync(path.join(DATA_DIR, "bx_files", T.c1.id)));
  assert.equal((await api("POST", `/settlements/${r.data.id}/purge`, { token: T.li })).data.count, items.length);
  assert.ok(!fs.existsSync(path.join(DATA_DIR, "bx_files", T.c1.id)), "发票文件删掉了");
  assert.equal((await api("GET", "/settlements", { token: T.admin })).data.list[0].kept, 0);
  assert.equal((await api("DELETE", "/settlements/" + r.data.id, { token: T.li })).status, 200);
});

test("参数校验：金额、日期、只能用自己传的文件", async () => {
  const ok = { category: "车费", amount: "1", spentOn: "2026-11-01", files: [] };
  for (const [k, v] of [["amount", "1.234"], ["amount", "0"], ["spentOn", "2026-02-30"], ["spentOn", "2099-01-01"]]) {
    assert.equal((await api("POST", "/claims", { token: T.zhang, json: { ...ok, [k]: v } })).status, 400, k + "=" + v);
  }
  const theirs = await fileIds(T.li, [[PDF, "李四的.pdf", "application/pdf"]]);
  assert.equal((await api("POST", "/claims", { token: T.zhang, json: { ...ok, files: theirs } })).status, 400);
});

test("删除员工：不能再登录，微信绑定一起解除", async () => {
  assert.equal((await api("DELETE", "/staff/" + T.zhaoId, { token: T.admin })).status, 200);
  assert.equal((await api("GET", "/me", { token: T.zhao })).status, 401);
  assert.equal((await api("POST", "/wx/login", { json: { code: "mock:openid-zhao" } })).data.needBind, true);
});

test("修改密码：原密码要对，改完新密码能登录", async () => {
  assert.equal((await api("PUT", "/me/password", { token: T.zhang, json: { oldPassword: "x", newPassword: "abcdef" } })).status, 400);
  assert.equal((await api("PUT", "/me/password", { token: T.zhang, json: { oldPassword: "123456", newPassword: "abcdef" } })).status, 200);
  assert.equal((await api("POST", "/login", { json: { phone: "13800000001", password: "abcdef" } })).status, 200);
});

test("登录限流：同一个手机号连续输错 8 次后锁住", async () => {
  for (let i = 0; i < 8; i++) await api("POST", "/login", { json: { phone: "13800000003", password: "bad" } });
  assert.equal((await api("POST", "/login", { json: { phone: "13800000003", password: "123456" } })).status, 429);
});

test("前端静态资源：首页、manifest 不缓存、单页兜底；小程序配置接口公开", async () => {
  const home = await call("GET", "/");
  assert.equal(home.status, 200);
  assert.match(home.data.toString(), /费用报销/);
  assert.match((await call("GET", "/manifest.webmanifest")).headers.get("cache-control"), /no-cache/);
  assert.equal((await call("GET", "/some/deep/link")).status, 200);
  assert.equal((await api("GET", "/wx/config")).status, 200);
  assert.equal((await api("GET", "/nope", { token: T.admin })).status, 404);
});

(async () => {
  await waitForServer();
  await sleep(50);
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log("  ✓", name); }
    catch (e) { failed++; console.log("  ✗", name, "\n    ", e && e.stack ? e.stack.split("\n").slice(0, 3).join("\n     ") : e); }
  }
  console.log(`\n${tests.length - failed}/${tests.length} 通过`);
  if (failed) console.log("\n--- 服务端日志 ---\n" + serverLog);
  cleanup();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); console.log(serverLog); cleanup(); process.exit(1); });
