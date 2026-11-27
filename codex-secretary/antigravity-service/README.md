# Antigravity 服务

React 页面在 app/antigravity 中。Python 网页服务通过受保护的 Unix socket 调用独立运行账号的官方 agy CLI。网页请求使用掌心助理网关的同源登录。配置模板在 deploy 中，安装时按现有服务器的服务账号和路径配置。

- 将 server.py、provider.py、worker.py 和 usage_terminal.py 安装到 /opt/palm-antigravity/app。
- 用 requirements.txt 把固定版本的终端依赖安装到 /opt/palm-antigravity/lib，供执行单元的 PYTHONPATH 使用。
- 按 deploy/web.env.example 设置网页 Origin，并配置执行账号代理、D-Bus 和用户服务。
- 将 /api/antigravity/ 的代理包含在现有 HTTPS 站点内，该路径需要掌心助理会话。/antigravity 由掌心助理 React 应用提供。
- 执行账号使用 Google OAuth。余额读取官方 CLI 的 /usage 和 /credits，终端需由账号持有人完成首次设置。积分未启用时原样显示该状态。
- 服务启动对现有 SQLite 做添加字段迁移。升级前先在服务空闲时备份数据库。工作文件目录和账户配置由部署端维护。
- 在本目录运行 python3 tests/smoke.py 和 python3 tests/usage.py。测试使用模拟 ACP 和临时目录。
