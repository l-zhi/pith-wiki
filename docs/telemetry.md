# 可选运行诊断

默认关闭，不启动收集端、不创建诊断数据库、不发送网络请求。历史 Wiki、会话 JSONL、队列状态格式不因追踪而迁移。运行、阅读、搜索和更新都不依赖 Phoenix 可达。

需要诊断时，在现有 `config.json` 添加以下配置并重新打开应用：

```json
{
  "telemetry": {
    "enabled": true,
    "endpoint": "http://127.0.0.1:6006/v1/traces",
    "apiKeyEnv": "PITH_TELEMETRY_API_KEY"
  },
  "secrets": {
    "PITH_TELEMETRY_API_KEY": "通过本地配置填写，勿提交到 Git"
  }
}
```

这只是需要合并到已有配置的片段，不能覆盖原配置中的模型与资料路径。本地无认证收集端可省略 `apiKeyEnv` 和对应 secret。远端只允许 HTTPS；HTTP 限 localhost/127.0.0.1/::1。地址必须显式以 `/v1/traces` 结尾，不接受 URL 用户名、密码、查询串或片段。将 `enabled` 改为 false 并重启即可停止后续导出，已在远端保存的诊断由该服务自行管理。

仅启用后才加载 OpenTelemetry。使用官方 SDK 的独立 provider、批处理器与 OTLP Protobuf 编码器，没有注册进程全局 provider，也不自动加载任何 HTTP/LLM 自动埋点。HTTP 发送只使用上述端点和指定凭据；不继承其他软件的 `OTEL_*` 端点或 headers，不跟随重定向，不重试。

Phoenix 当前 `/v1/traces` 接口只接受 `application/x-protobuf`；实现采用官方编码器而不是手写协议。[Phoenix 接收端](https://github.com/Arize-ai/phoenix/blob/main/src/phoenix/server/api/routers/v1/traces.py)；协议和 SDK 参考 [OTLP](https://opentelemetry.io/docs/specs/otlp/) 与 [OpenTelemetry JavaScript](https://opentelemetry.io/docs/languages/js/instrumentation/)。本项目使用自有受限 HTTP 发送层，避免默认 exporter 合并环境变量中的额外认证头。

## 记录范围

- `session.turn`：从会话执行到持久化结果；错误与取消分别记录。
- `context.build`：显式资料范围的上下文准备。
- `model.request`：pi 的回答/摘要调用，以及结构化 Wiki 生成请求；有实际返回用量时记录 token 数。
- `tool.call`：工具执行状态和耗时，不记录参数或返回内容。
- `queue.attempt`：每次队列处理的状态，失败重试分别生成 span；相同任务用哈希关联，尝试序号沿用现有 `attemptCount`。

运行身份使用 SDK trace/span ID，不增加持久化 Run 实体。同一执行中的父子关系通过每个 Engine 自有的异步上下文传递；不同并发会话互不共享上下文。定时任务产生的会话位于对应队列尝试之下。跨重启的尝试通过稳定任务哈希查找，不持久化一个跨重启长 span；尚未实现交互入队请求与未来尝试之间的持久化 trace link。

输出内容采用字段白名单：固定操作名、固定结果码、有限数字指标，以及 session/job/model/tool 标识的 SHA-256。原始标识、路径、资料内容、提示词、回答、工具参数、错误原文、密钥和自定义任意属性均不导出。哈希只用于关联，不代表允许上传原文；模型/工具的实际名称需在本地按相同哈希核对。未添加模型价格/费用字段，不把未知费用记为零。

## 故障与容量

每个 Engine 最多缓冲 256 个结束 span，每批 32 个，约 1 秒后发送；另有最多一个正在导出的普通批次。溢出丢弃诊断，不阻塞工作。每次 HTTP 最多等待 1 秒；停止 Engine 时最多给诊断 1.5 秒，之后中止发送。导出失败、无地址或无效地址降级为空操作，不改变业务成功/失败结果。应用退出时可能丢失尚未导出的记录，不能用 span 数量替代队列或会话权威计数。

全局脱敏开关关闭也不会解除上述字段白名单。没有提供上传完整对话或原文的选项。诊断仅辅助定位，业务状态仍以现有队列/会话/文件为准。

## 验证范围

`tests/telemetry.test.ts` 验证默认关闭、端点限制、跨会话隔离、敏感哨兵、缓冲/关闭上限、实际 Protobuf HTTP 请求及重定向拒绝。`desktop/tests/telemetryRuntime.test.ts` 使用真实 pi、SessionManager、队列重试与本机 HTTP 模型响应检查链路和用量。

实际 Phoenix 部署的认证、接收、页面展示及保留策略仍需按目标实例联调。这些本地测试不代表已完成真实 Phoenix 验收；Phoenix 仍是可选功能。
