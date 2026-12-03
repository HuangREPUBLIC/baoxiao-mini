"use strict";
/**
 * 微信接口：小程序登录换 openid、一次性订阅消息、企业微信群机器人。
 *
 * 配置（.env）：
 *   WX_APPID / WX_SECRET               小程序的 AppID 和 AppSecret（小程序后台 → 开发管理 → 开发设置）
 *   WX_TPL_TODO / WX_TPL_RESULT        订阅消息模板 ID：「新的报销待审批」「报销审批结果」，不填就不发
 *   WX_TPL_TODO_FIELDS / WX_TPL_RESULT_FIELDS
 *                                      模板字段怎么填（JSON），每个模板的字段名不一样，选好模板后照着它的字段写，例如
 *                                      {"thing1":"{name}","amount2":"{amount}","thing3":"{category}","time4":"{time}"}
 *                                      能用的占位符：{name} {amount} {category} {status} {reason} {date} {time}
 *   WX_MP_STATE                        点订阅消息打开哪个版本：formal 正式版（默认）/ trial 体验版 / developer 开发版
 *   WECOM_WEBHOOK                      企业微信群机器人地址（可选）：有新报销待审批就往群里发一条
 *   WX_MOCK=1                          本地开发/测试用：不连微信，wx.login 的 code 写成 "mock:任意字符串" 就当 openid；
 *                                      订阅消息和群机器人不真发，只记到 DATA_DIR/wx-mock.jsonl
 *
 * 发消息都是「尽力而为」：失败只打日志，不影响报销流程本身（站内通知照样有）。
 */
const MOCK = process.env.WX_MOCK === "1" || process.env.NODE_ENV === "test";
// 模拟模式下任何人都能冒充任何 openid，正式环境绝不能开
if (MOCK && process.env.NODE_ENV === "production") throw new Error("WX_MOCK=1 不能在 NODE_ENV=production 下使用");
// MOCK 模式下「发出去」的消息记到 DATA_DIR/wx-mock.jsonl（测试里读它检查；本地开发也能看到会发什么）
const fs = require("fs");
const path = require("path");
const record = (m) => { try { fs.appendFileSync(path.join(process.env.DATA_DIR || path.resolve(__dirname, "..", "data"), "wx-mock.jsonl"), JSON.stringify(m) + "\n"); } catch (e) { } };

const cfg = () => ({
  appid: process.env.WX_APPID || "", secret: process.env.WX_SECRET || "",
  tplTodo: process.env.WX_TPL_TODO || "", tplResult: process.env.WX_TPL_RESULT || ""
});

// wx.login 拿到的 code → openid。失败抛带 status 的错误
async function code2openid(code) {
  code = String(code || "");
  if (!code) throw Object.assign(new Error("缺少登录凭证"), { status: 400 });
  if (MOCK) {
    if (!code.startsWith("mock:") || code.length < 6) throw Object.assign(new Error("登录凭证无效"), { status: 400 });
    return code.slice(5, 69);
  }
  const { appid, secret } = cfg();
  if (!appid || !secret) throw Object.assign(new Error("服务器还没配置小程序 AppID / AppSecret"), { status: 500 });
  const url = "https://api.weixin.qq.com/sns/jscode2session?" + new URLSearchParams({ appid, secret, js_code: code, grant_type: "authorization_code" });
  const j = await (await fetch(url)).json();
  if (!j.openid) {
    console.error("[wx] jscode2session 失败", j.errcode, j.errmsg);
    throw Object.assign(new Error("微信登录失败，请重新打开小程序"), { status: 400 });
  }
  return j.openid;
}

// access_token：用 stable_token 接口（多处调用不会互相顶掉），缓存到过期前 5 分钟
let tokenCache = { v: "", exp: 0 };
async function accessToken() {
  if (tokenCache.v && tokenCache.exp > Date.now()) return tokenCache.v;
  const { appid, secret } = cfg();
  const r = await fetch("https://api.weixin.qq.com/cgi-bin/stable_token", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grant_type: "client_credential", appid, secret })
  });
  const j = await r.json();
  if (!j.access_token) throw new Error(`stable_token 失败 ${j.errcode} ${j.errmsg}`);
  tokenCache = { v: j.access_token, exp: Date.now() + (j.expires_in - 300) * 1000 };
  return tokenCache.v;
}

function fieldsOf(kind) {
  const raw = process.env[kind === "todo" ? "WX_TPL_TODO_FIELDS" : "WX_TPL_RESULT_FIELDS"] || "";
  if (raw) { try { return JSON.parse(raw); } catch (e) { console.error("[wx] 模板字段配置不是合法 JSON：", kind); } }
  return null;
}
// 订阅消息的字段有长度限制（thing 20 字、name 10 字…），统一截到 20 字以内，超出微信会整条拒收
const clip = (s) => { s = String(s == null ? "" : s); return s.length > 20 ? s.slice(0, 19) + "…" : s; };

/**
 * 发一条一次性订阅消息。kind: "todo"（有新报销待你审批）/ "result"（你的报销有结果了）
 * vars: { name, amount, category, status, reason, date, time }
 * 用户在小程序里点过「允许」才发得出去，每点一次只能发一条——没订阅时微信返回 43101，正常现象，不当错误。
 */
async function subscribe(openid, kind, vars, page) {
  if (!openid) return;
  const c = cfg();
  const tpl = kind === "todo" ? c.tplTodo : c.tplResult;
  const fields = fieldsOf(kind);
  if (MOCK) { record({ type: "subscribe", openid, kind, vars }); return; }
  if (!tpl || !fields || !c.appid) return;
  const data = {};
  for (const [k, pattern] of Object.entries(fields)) {
    data[k] = { value: clip(String(pattern).replace(/\{(\w+)\}/g, (m, v) => (vars[v] == null ? "" : vars[v]))) || "-" };
  }
  try {
    const t = await accessToken();
    const r = await fetch("https://api.weixin.qq.com/cgi-bin/message/subscribe/send?access_token=" + t, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ touser: openid, template_id: tpl, page: page || "pages/index/index", data,
        miniprogram_state: process.env.WX_MP_STATE || "formal", lang: "zh_CN" })
    });
    const j = await r.json();
    if (j.errcode === 40001 || j.errcode === 42001) tokenCache = { v: "", exp: 0 };   // token 失效，下次重新拿
    if (j.errcode && j.errcode !== 43101) console.error("[wx] 订阅消息发送失败", kind, j.errcode, j.errmsg);
  } catch (e) { console.error("[wx] 订阅消息发送出错", e.message); }
}

// 企业微信群机器人：一条纯文本。没配置就不发
async function wecom(text) {
  const url = process.env.WECOM_WEBHOOK || "";
  if (MOCK) { record({ type: "wecom", text }); return; }
  if (!url) return;
  try {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ msgtype: "text", text: { content: text } }) });
    const j = await r.json();
    if (j.errcode) console.error("[wecom] 发送失败", j.errcode, j.errmsg);
  } catch (e) { console.error("[wecom] 发送出错", e.message); }
}

// 小程序要知道模板 ID 才能弹「允许接收通知」，这个是公开的
const publicConfig = () => ({ tplTodo: cfg().tplTodo, tplResult: cfg().tplResult });

module.exports = { code2openid, subscribe, wecom, publicConfig, MOCK };
