# 掌心助理

掌心助理是面向手机与网页的 Codex 助理客户端，包含网页/API 服务、Android 客户端和 HarmonyOS NEXT 客户端源码。

查看 [掌心助理发布页](https://wiseliang.cloud/palm-secretary/release/) 和 [图文使用指南](https://wiseliang.cloud/palm-secretary/guide.html)。发布页源文件位于 [`codex-secretary/public/release/index.html`](codex-secretary/public/release/index.html)。

## 目录

- `codex-secretary/`：网页前端与 API 服务，版本以 `package.json` 为准。
- `palm-secretary-android/`：Android WebView 客户端
- `palm-secretary-harmony/`：HarmonyOS NEXT 客户端

Web/API 与原生客户端独立编号。安装包见 [GitHub Releases](https://github.com/wiseliang/palm-secretary/releases)。HarmonyOS v0.1.1 待真机验证。

## 安全说明

仓库不包含服务器环境变量、登录凭据、证书私钥、签名材料、构建缓存或安装包。部署前请根据各项目的示例配置创建本地配置。
