# Magpie Gemini Web Tools

基于 [501NoClue/magpie-gemini-web](https://github.com/501NoClue/magpie-gemini-web) 0.21.11 二次开发。1.2.0 提供 Gemini Web 与 Google AI Studio 两个独立登录入口。工具调用增强仅用于 `gemini-web`，`ai-studio` 保留原有模型转发方式。没有全局钩子或中间件，不编辑 Harness 配置。

## 登录和重新登录

在 Magpie 的服务商页面选择对应服务，点击「登录」。已有账号可用时无需重新登录。安装、模型请求和后台检查不会主动弹出登录窗口。

- **Gemini Web Tools**　选择「独立窗口登录并手动绑定」。首次使用留空即用窗口编号 1。为不同账号分配不同编号，重新登录时用原编号。Google 账号索引和窗口编号是两个字段，单账号请将索引留空。在独立窗口完成 Google 验证后，按 Magpie 原有提示在本机完成绑定。仅网页登录不会自动连接后端。浏览器保留本机资料，插件不会自动读取浏览器凭据。后台续期失败或 Google 撤销会话后仍可能需要重新验证。
- **Google AI Studio**　选择「独立窗口登录 Google AI Studio」，再选择添加新账号或需要重新登录的账号。由 AIStudio2API 打开 Camoufox，完成后返回 Magpie。首次可能要下载约 1.3 GB，若超过 Magpie 的 10 分钟等待时间，请在准备完成后重新发起。已可用账号直接连接，不重复开窗。如需查看下载进度，可用「打开本地账号管理页」。

Web 桌面窗口使用本机 Chrome、Edge 或 Chromium，在 `~/.local/share/magpie-login-profiles/gemini-web/<编号>` 持久保存浏览器资料。资料会保留在电脑上，请只在可信设备上使用。它与日常浏览器、Studio 的登录窗口分开。未找到浏览器时请选择手动配置。设置 `openBrowser: false` 或在容器中运行时不提供 Web 自动开窗。GWM 模式仍使用已有后端自己的登录流程。

## 安装

保持 Magpie 运行。使用本地 ZIP 时，先解压到固定目录，再执行 `magpie plugin add "包含 package.json 的完整目录路径"`。保留此目录。GitHub 安装跟随仓库当前版本，安装后请核对版本号。

```text
github:sumo1111/magpie-gemini-web-tools
```

```sh
magpie plugin add github:sumo1111/magpie-gemini-web-tools
```

- **从 1.1.0 升级** 默认也注册 `ai-studio`。请保留原插件，两个包共享原来的后端目录，卸载原版可能触发清理。插件各自的代理和选项独立保存。想让原版继续负责 Studio，可将专用版的插件选项设为 `{"studioEnabled":false}`，或使用 `magpie plugin use magpie-gemini-web@latest ai-studio`。选择专用版可执行 `magpie plugin use github:sumo1111/magpie-gemini-web-tools ai-studio`。
- **首次使用** 在模型提供方中选择 Gemini Web Tools，按向导登录或连接已有后端。若原登录未沿用，请在此处重新连接。代理和自定义插件选项按插件分别保存。
- **验证** 执行 `magpie plugin list` 检查 gemini-web 的服务插件。若先前固定过提供方，按列表提示切换。客户端新建会话，选择原有的 `gemini-web/模型名`。
- **账号排查** 依次检查 Gemini Web 提供方是否开启、Magpie 是否已连接后端、后端是否有启用的 Google 账号。三项可以处在不同状态。插件在额度页给出本地账号池的启用情况，不自动启用停用账号或改变登录。

## 可选的 GWM 兼容模式

参考 [gemini_web_mcp](https://github.com/ronert2640/gemini_web_mcp) 的工具流校验和已保存会话处理方式。已有独立运行的 GWM OpenAI 兼容服务时，先将专用插件选项设为 `{"gwm":true}`，再在「连接已有后端」填写该服务的本机 OpenAI 地址和服务 API 密钥。不要填写 Google 账号凭据。此选项不安装 GWM、不启动浏览器、不迁移账号。模型来自服务的 `/models`。

GWM 模式下，工具请求会带有 `X-GW-Verified-Stream: 1`。为避免已保存的网页会话被重复提交，插件只验证这一次返回的结构化调用，关闭补发纠错和模拟请求。此模式已用协议模拟服务测试，尚未实测 GWM 浏览器端。

## 验证工具执行

先在当前助手或 Agent 中启用计算器工具。发送下列两行，观察客户端工具卡片和返回值。

```text
/必须调用工具
先用计算器计算 17 × 42，再用上一步的结果加 9。
```

预期分别为 714 和 723。首行指令只在用户最新消息中生效，收到该轮工具结果后解除。部分客户端会拦截斜杠命令，可通过 API 设置 `tool_choice` 为 `required` 或指定函数。明确禁用工具时不会强制调用。客户端负责实际执行、授权和回传。

## 能力与边界

- 支持单候选 OpenAI Chat Completions 函数工具、JSON 与 SSE、并行结果 ID 关联、参数校验。Responses 和 Messages 依赖 Magpie 的协议转换。
- 网页版使用提示词模拟调用。自动模式允许普通回答，不能保证每次都选对工具。普通代码示例或文字不会变成执行指令。请核对真实工具记录。
- 默认模式先验证后端结构化调用。交付前若发现可纠正的格式错误或漏掉强制调用，可追加一次同模型纠错请求。明确要求工具时，若仍缺失调用、参数错误或只收到旧格式，可再发一次带随机标记的 JSON 请求，校验工具名、参数和选择限制后交给客户端。每轮最多三次模型请求，可能增加等待时间并消耗网页额度。关闭第三级可设置 `webToolSimulation: false`。
- 账号、限流和上游 HTTP 错误不触发工具纠错。显式会话和已保存会话标记不会触发插件补发。客户端及原后端有独立重试机制，跨请求写入仍需客户端确认。插件不回退至 AI Studio。
- 在本插件的选项中将 `webToolEnhancement` 设为 false 可关闭增强，将 `webToolDiagnostics` 设为 true 可查看阶段、尝试次数和耗时。诊断默认关闭。原 `allowTools` 开关继续有效。
- 首次配置可能从上游下载后端，版本和校验值见 [清单](lib/backend-release.json)。并用时请避免对共享后端版本做相互冲突的更新。本插件卸载时不主动清理共享目录。

## 开发与许可

使用 Node.js 22 或更新版本运行 `npm test`。校验器已打包，安装插件无需手动安装依赖。重新构建时执行 `npm ci --prefix build`，再运行 `bun build ./build/schema-deps.mjs --target=node --format=esm --minify --outfile=./lib/web-tool-validator.mjs`。

上游代码使用 [MIT 许可](LICENSE)，Web 后端来源见 [gemini-web2api-go](https://github.com/zexadev/gemini-web2api-go) 和 [LICENSE-UPSTREAM](LICENSE-UPSTREAM)。Studio 沿用 [AIStudio2API](https://github.com/Mag1cFall/AIStudio2API) 和 [LICENSE-AISTUDIO](LICENSE-AISTUDIO)。校验器及依赖许可见 [web-tool-licenses.txt](lib/web-tool-licenses.txt)。本项目没有发布到 npm，未申请加入 Magpie 市场。
