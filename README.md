# Magpie Gemini Web Tools

在 Magpie 中增强 Gemini 网页版的工具调用。基于 [501NoClue/magpie-gemini-web](https://github.com/501NoClue/magpie-gemini-web) 0.21.11 二次开发，独立维护，仅注册原有的 `gemini-web`，不接管 Google AI Studio。

## 安装

保持 Magpie 运行。在「插件」添加入口粘贴以下来源，或在终端执行安装命令。第三方插件会在本机运行，请先确认来源。

```text
github:sumo1111/magpie-gemini-web-tools
```

```sh
magpie plugin add github:sumo1111/magpie-gemini-web-tools
```

- **已安装原版** 请保留原插件，尤其是仍使用 AI Studio 时。两个包共享 Web 后端目录，卸载原版可能触发清理。请勿为切换而卸载原版。
- **首次使用** 在模型提供方中选择 Gemini Web Tools，按向导登录或连接已有后端。若原登录未沿用，请在此处重新连接。代理和自定义插件选项按插件分别保存。
- **验证** 执行 `magpie plugin list` 检查 gemini-web 的服务插件。若先前固定过提供方，按列表提示切换。客户端新建会话，选择原有的 `gemini-web/模型名`。
- **本地安装** 下载 ZIP 并解压到固定目录，执行 `magpie plugin add "包含 package.json 的完整目录路径"`。请保留此目录。后端下载和模型请求仍需要联网。

## 验证工具执行

先在当前助手或 Agent 中启用计算器工具。发送下列两行，观察客户端工具卡片和返回值。

```text
/必须调用工具
先用计算器计算 17 × 42，再用上一步的结果加 9。
```

预期分别为 714 和 723。首行指令只在用户最新消息中生效，收到该轮工具结果后解除。部分客户端会拦截斜杠命令，可通过 API 设置 `tool_choice` 为 `required` 或指定函数。明确禁用工具时不会强制调用。客户端负责实际执行、授权和回传。

## 能力与边界

- 支持单候选 OpenAI Chat Completions 函数工具、JSON 与 SSE、并行结果 ID 关联、参数校验。Responses 和 Messages 依赖 Magpie 的协议转换。
- 网页版使用提示词模拟调用。自动模式允许普通回答，不能保证每次都选对工具。插件只接受后端结构化调用，不把普通代码示例或文字当成执行指令。请核对真实工具记录。
- 交付前若发现格式错误或漏掉强制调用，可追加一次同模型纠错请求，消耗网页额度。工具片段先校验后交付，可能增加等待时间。客户端及原后端有独立重试机制，跨请求写入仍需客户端确认。插件不回退至 AI Studio。
- 在本插件的选项中将 `webToolEnhancement` 设为 false 可关闭增强，将 `webToolDiagnostics` 设为 true 可查看阶段、尝试次数和耗时。诊断默认关闭。原 `allowTools` 开关继续有效。
- 首次配置可能从上游下载后端，版本和校验值见 [清单](lib/backend-release.json)。并用时请避免对共享后端版本做相互冲突的更新。本插件卸载时不主动清理共享目录。

## 开发与许可

使用 Node.js 22 或更新版本运行 `npm test`。校验器已打包，安装插件无需手动安装依赖。重新构建时执行 `npm ci --prefix build`，再运行 `bun build ./build/schema-deps.mjs --target=node --format=esm --minify --outfile=./lib/web-tool-validator.mjs`。

上游代码使用 [MIT 许可](LICENSE)，后端来源见 [gemini-web2api-go](https://github.com/zexadev/gemini-web2api-go) 和 [LICENSE-UPSTREAM](LICENSE-UPSTREAM)。校验器及依赖许可见 [web-tool-licenses.txt](lib/web-tool-licenses.txt)。本项目没有发布到 npm，未申请加入 Magpie 市场。
