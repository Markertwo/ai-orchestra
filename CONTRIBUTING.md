# 参与贡献 / Contributing

[English](#english)

欢迎报告问题、提建议、改文档、写代码。不会写代码也能帮忙：试用后告诉我们哪里看不懂、哪里卡住，就很有价值。

## 反馈

- 报告问题或提建议：[新建 issue](https://github.com/Markertwo/ai-orchestra/issues/new/choose)
- 安全漏洞：看 [SECURITY.md](SECURITY.md)，不要公开细节

## 修改代码

需要 Windows、Node.js 22.12 或更高版本、Git；命令行版的测试还需要 Python。

1. 在 GitHub 上点 **Fork**，得到你自己的一份副本，再把它克隆到本机。
2. 安装并启动：

   ```powershell
   cd desktop
   npm ci
   npm start
   ```

3. 新建一个分支，做一处改动。较大的改动请先开 issue 商量，免得白做。
4. 运行检查：

   ```powershell
   npm run check
   npm test
   npm run test:ui
   ```

   这些测试使用模拟的 AI 程序，不消耗你的额度。
5. 提交 Pull Request，写明改了什么、为什么、怎么验证的。

代码结构和约定见 [docs/ENGINEERING.md](docs/ENGINEERING.md)。

几点要求：

- 一个 Pull Request 只做一件事；修 bug 时请带上能重现它的测试。
- 新增依赖前先在 issue 里说明理由。
- 不要提交密钥、运行记录和个人路径。
- 可以用 AI 辅助，但请自己读懂、测试过再提交，并在说明里写明。

提交的内容按本项目的 [MIT 许可证](LICENSE)发布。

## 成为维护者

项目正在寻找共同维护者。提交修改不需要任何权限；有过几次可靠的贡献（代码、审查、整理 issue 或文档都算）后，可以在 issue 里提出，也可能由现有维护者邀请。

维护者负责回复 issue、审查和合并 Pull Request。所有改动，包括维护者自己的，都应通过自动检查。

## 相处方式

对事不对人，尊重不同水平和不同语言的参与者。骚扰、侮辱和泄露他人隐私的内容会被删除，严重者会被禁止参与。

## English

Bug reports, ideas, documentation and code are all welcome, in Chinese or English.

- **Feedback:** [open an issue](https://github.com/Markertwo/ai-orchestra/issues/new/choose). For vulnerabilities, see [SECURITY.md](SECURITY.md).
- **Code:** fork the repository, run `npm ci` and `npm start` in `desktop`, make one focused change, then run `npm run check`, `npm test` and `npm run test:ui`. Tests use scripted stand-ins and do not spend your quota. Discuss larger changes or new dependencies in an issue first.
- **Pull requests:** say what changed, why, and how you tested it. AI assistance is fine if you have read and tested the result and say so. Contributions are released under the [MIT license](LICENSE).
- **Co-maintainers wanted:** after a few reliable contributions (code, reviews, triage or docs), say so in an issue or you may be invited.
- **Conduct:** be respectful. Harassment, insults and sharing private information are not accepted.
