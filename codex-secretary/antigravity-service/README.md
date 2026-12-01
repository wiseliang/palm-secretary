# Antigravity 服务

React 页面在 app/antigravity 中。Python 网页服务通过受保护的 Unix socket 调用独立运行账号的官方 agy CLI。网页请求使用掌心助理网关的同源登录。配置模板在 deploy 中，安装时按现有服务器的服务账号和路径配置。修改页面前请阅读 [Antigravity 界面规范](../app/antigravity/DESIGN.md)。

- 将 server.py、uploads.py、provider.py、worker.py、usage_terminal.py、cli_update.py 和 handoff_files.py 安装到 /opt/palm-antigravity/app。
- 用 requirements.txt 把固定版本的终端依赖安装到 /opt/palm-antigravity/lib，供执行单元的 PYTHONPATH 使用。
- 按 deploy/web.env.example 设置网页 Origin，并配置执行账号代理、D-Bus 和用户服务。
- 将 /api/antigravity/ 的代理包含在现有 HTTPS 站点内，该路径需要掌心助理会话。/antigravity 由掌心助理 React 应用提供。
- 执行账号使用 Google OAuth。余额读取官方 CLI 的 /usage 和 /credits，终端需由账号持有人完成首次设置。积分未启用时原样显示该状态。
- 服务启动对现有 SQLite 做添加字段迁移。升级前先在服务空闲时备份数据库。工作文件目录和账户配置由部署端维护。
- 在本目录运行 python3 tests/smoke.py 和 python3 tests/usage.py。测试使用模拟 ACP 和临时目录。

如需部署者明确授权的服务器管理模式，可将 `deploy/full-access.conf.example` 作为 `antigravity-engine@.service` 的 drop-in，配合为 `antigravity` 账号单独配置的 sudoers 规则。CLI 设置中的 `enableTerminalSandbox` 设置为 `false`。变更后执行 `systemctl daemon-reload`，后续连接会使用新权限。未设置 `PALM_AGY_FULL_ACCESS=1` 时，worker 启动时强制开启终端沙箱。

## 附件上传

单附件最多 95 MiB。20 MiB 以内直接上传，更大的文件按 8 MiB 分片确认并支持续传。会话自最后一次有效活动起保留 24 小时。暂存目录 `.palm-upload-staging` 在工作区根目录下。它需要与项目附件目录处于同一文件系统，以便完整文件原子发布。现有 HTTPS 网关的 20 MiB 请求体配置可容纳分片。

## Antigravity CLI 更新

为网页服务账号创建 `/var/lib/palm-antigravity-cli`，所有者设为 `palm-antigravity:palm-antigravity`，权限设为 `0755`，执行服务账号只需读取和执行。将 `deploy/cli-update.conf.example` 安装为网页服务的 systemd drop-in，重载 systemd 后重启网页服务。安装并同时更新 `worker.py` 和 `cli_update.py` 后，用户即可在 Google 账号面板检查并确认更新。

更新使用 Google 的 Linux 发布清单与 SHA-512 校验。执行服务通过 ACP 初始化验证候选版本，随后原子切换 `current`。旧的托管 CLI 保存为 `previous`，首次更新前的 CLI 位于 `/opt/palm-antigravity/bin/agy`。需要人工回退时，可在任务结束后以管理员权限将 `previous` 原子重命名为 `current`；首次更新可移走 `current`，恢复从原安装位置启动。OAuth 配置由执行账号继续使用。

## 双向项目接替

掌心助理 API 管理确认记录和暂存快照。Antigravity 只通过独立的 `handoff.sock` 交换文件。创建专用组 `palm-handoff`，给 `palm-secretary-api.service` 和 `palm-antigravity.service` 加 `SupplementaryGroups=palm-handoff`，并给 Antigravity 网页服务加 `Environment=PALM_HANDOFF_GROUP=palm-handoff`。这个套接字的权限是 `0660`。HTTPS 网关继续使用原有 `web.sock`。掌心助理默认从同一发布目录运行 `antigravity-service/handoff_files.py`，也可通过 `PALM_HANDOFF_HELPER` 和 `PALM_HANDOFF_SOCKET` 指定部署位置。

升级时同时安装 `server.py`、`worker.py` 和 `handoff_files.py`。先等待两侧任务结束，再重启服务。文件上限为 500 个、32 MiB，Git 包计入总大小。Git 同一提交之间可选择未提交的工作区文件，保留原端和目标端现有暂存状态。已提交的新版本仍作为一个整体快进。目标项目的文件校验、合入和恢复使用 Linux `renameat2`，要求暂存与项目位于同一文件系统。

转交和送审都先读取源侧文件预检。附件、成果和普通工作区文件可取消勾选，接收侧合入时保留这些路径的现有内容。Git 提交包按实际生成的大小计入预检，生成过程用 `/usr/bin/prlimit` 限制输出。发送时继续校验源快照和体积。

合入前的项目目录保存到项目根的同级私有目录 `.palm-handoff-recovery`。现有目录副本上限为 128 MiB。若合入后项目内容或 Git 暂存状态有变化，恢复会拒绝覆盖。两个工作区继续由各自的服务账号访问。

在 `codex-secretary` 运行 `npm run build:server` 和 `node tests/handoff.mjs`，使用临时数据验证双向接替、重复提交、进程重启、冲突、浅克隆 Git、未提交文件筛选、部分合入和恢复。

### 手动任务复核

两侧已完成任务可以发起复核。复核请求记录来源任务、项目送审快照版本、成果和可用验证信息。接收时以独立项目安装快照，并在 Antigravity 创建空对话。用户决定何时发送复核消息，并通过接替记录手动提交报告。复核副本退出普通双向合入流程。原任务的复核记录保留报告及版本比较结果。
