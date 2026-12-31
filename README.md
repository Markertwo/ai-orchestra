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

- Windows（安装包只支持 64 位 x64）
- Node.js 22.12 或更高版本（安装包也需要：Claude Code 和 Antigravity 的安全检查要用它运行）
- Git
- 至少一种上述命令行工具，已安装并登录
- Python（仅命令行版和部分开发检查需要）

## 下载安装

从 [Releases](https://github.com/Markertwo/ai-orchestra/releases) 页面下载（页面上还没有文件时，说明安装包尚未发布，请从源码启动）：

- `AI-Orchestra-Setup-版本号-x64.exe`：安装包，只装给当前用户，并创建桌面和开始菜单快捷方式
- `AI-Orchestra-版本号-win-x64.zip`：免安装版，解压后运行 `AIOrchestra.exe`

程序没有数字签名，Windows 可能提示“未知发布者”；开启了“智能应用控制”（Smart App Control）的电脑可能会直接拦截，这时请从源码启动，不必为此关闭系统保护。请只从上面的页面下载；可以用 `Get-FileHash 文件名` 算出校验值，与 `SHA256SUMS.txt` 对照。

升级前请先从托盘图标选择“退出并停止任务”，再运行新的安装包。卸载不会删除运行记录，它们在 `%APPDATA%\AI Orchestra`。

## 从源码启动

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
- 没有代码签名和自动更新；新版本需要手动下载安装。
- 登录过期和额度用尽只用模拟程序测试过。
- 自动化测试使用模拟的 AI 程序；命令行工具更新后可能出现兼容问题。
- 同一文件夹同时只能有一个运行。
- 界面以中文为主。

## 反馈与参与

- [报告问题或提建议](https://github.com/Markertwo/ai-orchestra/issues/new/choose)，也可以在应用的“设置 → 运行诊断”里点“反馈问题”
- 想改代码或文档，请看[贡献指南](CONTRIBUTING.md)
- 正在寻找共同维护者，条件见[贡献指南](CONTRIBUTING.md#成为维护者)
- 安全漏洞请按 [SECURITY.md](SECURITY.md) 私下报告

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

This is an early version (0.2.0) with a mainly Chinese interface. Claude as a worker has no OS-level sandbox, and reads are unrestricted for both roles. When a release is available, download the installer or portable zip from [Releases](https://github.com/Markertwo/ai-orchestra/releases); it is unsigned and does not update itself. Node.js, Git and at least one signed-in CLI are still required. Runs use your own accounts and quota. This is an independent project, not an official product of Anthropic, OpenAI or Google. Claude and Codex were used during development.

Feedback is welcome in [issues](https://github.com/Markertwo/ai-orchestra/issues/new/choose). We are looking for contributors and co-maintainers: see [CONTRIBUTING](CONTRIBUTING.md#english).

## 许可证

[MIT](LICENSE)
