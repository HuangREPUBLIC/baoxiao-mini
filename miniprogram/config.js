/**
 * 小程序配置：上线前只需要改这里。
 *
 * BASE_URL：后端地址（不要以 / 结尾）
 *   - 正式：https://你的域名（要在小程序后台 → 开发管理 → 服务器域名 里，把它填进 request 和 uploadFile、downloadFile 合法域名）
 *   - 开发者工具里调试：http://localhost:3002，并在右上角「详情 → 本地设置」勾上「不校验合法域名」
 *   - 手机真机预览：电脑的局域网 IP，比如 http://192.168.1.10:3002（手机和电脑连同一个 Wi-Fi，同样要勾「不校验合法域名」并打开调试）
 *
 * DEV_MOCK_OPENID：本地调试用，不想配 AppSecret 时填一个任意字符串（比如 "test-zhangsan"），
 *   后端要用 WX_MOCK=1 启动；这时不连微信，直接把这个字符串当成你的微信身份。正式版必须留空。
 */
module.exports = {
  BASE_URL: "http://localhost:3002",
  DEV_MOCK_OPENID: ""
};
