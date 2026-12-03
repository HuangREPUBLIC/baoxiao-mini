// 金额（分）、日期、状态的显示，跟电脑网页一致
const pad = (n) => String(n).padStart(2, "0");

function money(cents) {
  const n = Math.round(cents || 0);
  const p = (Math.abs(n) / 100).toFixed(2).split(".");
  return (n < 0 ? "-" : "") + "¥" + p[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "." + p[1];
}
function today() { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function fmtDate(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd || "");
  if (!m) return ymd || "";
  return (+m[1] === new Date().getFullYear() ? "" : m[1] + "年") + `${+m[2]}月${+m[3]}日`;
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
const STATUS = { pending: ["待审批", "warn"], approved: ["已通过", "ok"], rejected: ["已驳回", "bad"], settled: ["已报销", "done"] };

// 列表、详情页用的报销单：加上显示用的字段
function decorate(c) {
  const st = STATUS[c.status] || ["", ""];
  return Object.assign({}, c, {
    moneyText: money(c.amount), dateText: fmtDate(c.spentOn), timeText: fmtTime(c.createdAt),
    statusText: st[0], statusCls: st[1],
    files: (c.files || []).map((f) => Object.assign({}, f, { isPdf: /pdf/.test(f.type) }))
  });
}

module.exports = { money, today, fmtDate, fmtTime, decorate, pad };
