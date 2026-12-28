# AI Orchestra

让两个真实的 AI 编程终端分工协作的桌面应用：**领导**负责规划和审查，**执行者**负责修改文件和运行命令。每轮结束后，由应用提交改动、运行验收命令，再把结果交给领导审查。

> 早期版本（0.2.0），在 Windows 上开发和测试。这是独立项目，不是 Anthropic、OpenAI 或 Google 的官方产品。

[English](#english)

## 主要功能

- 支持 Claude Code、Codex CLI、Antigravity CLI（`agy`），都可担任领导或执行者
- 左右两个真实终端，可以随时直接输入
- 最多 12 项验收检查，全部通过才接受完成
- 可限制轮次、token 用量和可改动的文件夹
- 查看改动、撤销整次运行、继续中断的运行
- 对话历史、持久任务队列和交付报告
- 另有 Python 命令行版（Claude 领导，Codex 执行）

## 环境要求

- Windows
- Node.js 22.12 或更高版本
- Git
- 至少一种上述命令行工具，已安装并登录
- Python（仅命令行版和部分开发检查需要）

## 启动

```powershell
cd desktop
npm ci
npm start
```

第一次启动会自动下载 Electron 运行程序，需要联网。

选择工作文件夹，写下目标，按 Enter 发送。

使用前请注意：

- 应用会在工作文件夹中创建 Git 提交；已有的未提交改动会先存为一个检查点。
- 选定文件夹即视为信任它，应用会自动确认启动时的信任提示。
- 运行会消耗你自己账号的额度。界面上的成本按 API 价格估算，不是账单。

## 命令行版

```powershell
python orchestra/orchestrate.py --workspace <文件夹> --verify "python -m unittest" --max-rounds 4
```

## 已知限制

- Claude 担任执行者时没有操作系统级沙箱，只靠权限规则和命令筛查，不能保证拦住所有越界命令。需要硬边界时，请用 Codex 担任执行者。
- 两个角色的读取范围都不受限制。
- 应用被强制结束、注销或关机后，不会自动恢复仍在运行的命令行程序。
- 没有安装包、代码签名和自动更新。
- 登录过期和额度用尽只用模拟程序测试过。
- 自动化测试使用模拟的 AI 程序；命令行工具更新后可能出现兼容问题。
- 同一文件夹同时只能有一个运行。
- 界面以中文为主。

## 测试

```powershell
cd desktop
npm run test:all
cd ..
python -m unittest discover -s tests
```

## 文档

- [工程结构](docs/ENGINEERING.md)
- [自动化程度](docs/AUTONOMY.md)
- [事件协议](docs/EVENTS.md)
- [Antigravity CLI 适配](docs/antigravity-cli.md)

## AI 协作说明

本项目的开发过程中使用了 Claude 和 Codex。

## English

AI Orchestra is a Windows desktop app that pairs two real AI coding terminals. A **lead** plans and reviews; a **worker** edits files and runs commands. After each round, the app commits the changes, runs your checks and passes the results back to the lead. Claude Code, Codex CLI and Antigravity CLI are supported in either role.

This is an early version (0.2.0) with a mainly Chinese interface. Claude as a worker has no OS-level sandbox, and reads are unrestricted for both roles. There is no installer, code signing or auto-update. Runs use your own accounts and quota. This is an independent project, not an official product of Anthropic, OpenAI or Google. Claude and Codex were used during development.

## 许可证

[MIT](LICENSE)
