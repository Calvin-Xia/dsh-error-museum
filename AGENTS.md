# AGENTS.md

dsh-error-museum 是 DeepSeek Harness 的「错误博物馆」插件：把已确认的失败按模型处置分馆陈列；显式开启后，把固定英文提示回灌到正在运行的 live 会话。

## 运行与验证

- 无构建步骤、无运行时依赖，Node.js ESM。改完先 `node --check` 每个改动文件。
- 测试：显式传入 `tests/` 下的 `*.test.js`（PowerShell 用 `Get-ChildItem tests -Filter *.test.js` 列文件）。直接跑 `node --test` 会误捡 gitignored 的 `_probe/*-test.mjs` 旧探针脚本，它们不属于受版本管理的测试。
- 离线预览与探针在 `_probe/`、`_preview/`（gitignored），命令见 README「开发」；离线预览用 `mini-react.js` 渲染真实 `client.js`，可点击截图。
- UI 改动后用离线预览在 1440 / 1024 / 390 宽度 × 明暗主题目检，并运行 `impeccable detect --json --changed`（应无发现）。
- 发布按 RELEASING.md：先同步文档、改 `package.json` 版本、提交，再打 `v<version>` 标签并推送；GitHub Actions 用 npm OIDC trusted publishing，仓库不存 token。

## 结构与约定

- `index.js`：Host 入口。`webServer` 通过可选 `ctx.inject` 注册路由；回灌监听不依赖 webServer。
- `client.js`：浏览器半，手写 `React.createElement` + 内联 CSS；不引入 JSX 或构建工具，保持单文件。文案字典 `DICT.zh` / `DICT.en` 同步维护。
- `src/pain.js`：物种规则与静态建议；`src/feedback.js`：回灌模板、触发、每会话预算、后果闭合的纯逻辑。
- `src/host/*`：corpus、API、feedback、feedback-store 等 Host 服务。状态写 `$DSH_HOME/dsh-error-museum/`（`feedback.json` 存开关与注入记录）。
- `tests/*.test.js`：`node:test`。状态类测试用临时 `DSH_HOME`，不要写到用户真实目录。
- 产品事实见 PRODUCT.md，术语见 GLOSSARY.md，使用说明见 README.md。现值为准，历史见 git。

## 不可破坏的边界

- 回灌默认关闭；只观察 `session/event`，只在产生失败的同一顶层 live Agent 上用 `agent.inject()` 追加消息。绝不改 system prompt、工具 schema、模型选择、历史消息或工具结果（不破坏 KV cache 前缀）；不进 subagent / workflow 子会话。
- 提醒固定英文模板，仅 11 个白名单物种，每个物种一条许可动作；不把错误原文、路径、工具名或模型生成文字写进模板；不写 context.md / AGENTS.md。
- 回灌白名单是 `src/feedback.js` 里独立的闭合表，不等于 `src/pain.js` 的全部物种。
- 保持无 `webServer` 的 profile 可激活，且不引入运行时依赖或构建工具。

## 当前状态

- 0.4.4：复核 DSH 0.4.0-rc.2；从 0.4.0-rc.1 升级无需功能代码改动，仅同步兼容性记录与发布版本。
- 0.4.3：适配 DSH 0.4.0-rc.1（Cordis 4.3），放宽 `engines.dsh` 并在 0.4.0-rc.1 上复核 Host/Client 表面。
- 0.4.2：轨迹内回灌（默认关闭）+ 面板运行时开关与注入记录 + 前端文案/间距收敛。
- Host 半只在 DSH 启动时加载：改动或升级后要重启 DSH，面板才会出现「自动回灌」；只刷新面板只会更新客户端。
