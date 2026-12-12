[English](README.en.md) | **简体中文**

# Home Assistant MCP Server

零依赖的 MCP stdio 服务，用于读取 Home Assistant 实体状态和调用服务器明确授权的服务。

## 运行要求

使用 Node.js 22 或更高版本。Node.js 18 和 20 已结束维护，项目未在这两个版本上测试。实时读取和服务调用需要配置 HA 地址和令牌。静态服务查询可以在没有 HA 配置时使用。[Node.js 版本状态](https://nodejs.org/en/about/previous-releases)

## 客户端配置

在仓库目录直接运行 `node ha-mcp-server.mjs`。不要把普通 `npm start` 配作 MCP 启动命令：npm 的启动提示会混入只应承载 JSON-RPC 的标准输出。让 MCP 客户端为它启动的服务进程单独设置环境变量。以下是回环测试地址和合成令牌示例。

```json
{
  "mcpServers": {
    "ha": {
      "command": "node",
      "args": ["/path/to/ha-mcp-server.mjs"],
      "env": {
        "HA_URL": "http://127.0.0.1:8123",
        "HA_TOKEN": "TEST_ONLY_TOKEN_not_a_real_credential_0001"
      }
    }
  }
}
```

## 安全模型

- 在 MCP 服务进程的环境变量中设置可信的 HA 地址和令牌。服务器据此固定上游地址，拒绝重定向，并对输出和 stderr 日志脱敏。日志省略请求体和响应体。工具输出应当作为不可信数据处理。 不要把真实令牌发到 AI 聊天中、作为工具参数传入或提交到代码仓库。如果已在聊天中分享真实令牌，请在 Home Assistant 中撤销并重新生成。
- 写入默认采用 `read-only`，开启 dry-run 也会拒绝写入。使用 `allowlist` 模式时，请求中的每个目标都必须通过服务器授权。收到策略拒绝后应停止尝试，避免重试或绕过策略。
- `HA_ALLOW_ACTIONS` 是用逗号分隔的规则列表。`domain.service:entity_id` 指定精确实体，`domain.service:domain.*` 为低风险服务指定同域通配目标，`domain.service` 用于无需目标的调用。示例 `light.turn_on:light.test_lamp,light.turn_off:light.*,shopping_list.add_item`。
- 即使允许列表中写入禁止项，内置禁用规则仍然生效。门锁、报警面板、卷帘、自动化和摄像头等高风险域要求精确实体，判定同时考虑服务域和目标域。设备、区域、楼层、标签、嵌套目标以及 `all` 等广泛选择器都会被拒绝。
- 写入策略用于服务调用。状态读取取决于配置的 HA 用户权限，并执行输出限制和脱敏。应使用权限尽可能小的专用 HA 用户。实时、缓存和静态服务元数据均只供参考。服务器策略独立决定写入权限和必需的目标。
- 优先使用 HTTPS。回环地址、私网或链路本地 IP、IPv6 唯一本地地址、单标签主机名以及以 `.local`、`.lan` 或 `.home.arpa` 结尾的名称默认可使用明文 HTTP。此项检查基于配置的主机名文本。只有在确认为可信 HTTP 端点时才启用例外。

## 配置项

| 变量 | 默认值 | 允许的值或作用 |
|---|---|---|
| `HA_URL` | 实时访问时必填 | HTTP(S) 地址，可带路径前缀。拒绝用户信息、查询和片段。 |
| `HA_TOKEN` | 实时访问时必填 | 原始令牌。去除首尾空白后为 1–4096 个可打印 ASCII 字符，内部无空白，且无 Bearer 前缀。 |
| `HA_ALLOW_INSECURE_HTTP` | `false` | 允许默认主机范围以外的可信明文 HTTP 地址。 |
| `HA_TIMEOUT_MS` | `30000` | 每次请求的超时，含排队时间。范围 1000–120000 毫秒。 |
| `HA_POLICY_MODE` | `read-only` | `read-only` 或 `allowlist`。`strict` 是 `allowlist` 的别名。 |
| `HA_ALLOW_ACTIONS` | 空 | 最多 200 条逗号分隔的规则，每条最多 120 字符。 |
| `HA_DRY_RUN` | `false` | 预览已授权的服务调用，预览期间不向 HA 发请求。 |
| `HA_MAX_TARGETS` | `5` | 每次调用允许 1–25 个不同目标。 |
| `HA_MAX_CALLS_PER_MINUTE` | `30` | 滚动一分钟内允许 1–600 次写入尝试。 |
| `HA_MAX_OUTPUT_CHARS` | `20000` | 状态和服务查询输出字符上限，范围 1000–100000。 |
| `HA_MAX_RESPONSE_BYTES` | `8388608` | HA 响应字节上限，范围 65536–33554432。 |
| `HA_LOG_LEVEL` | `info` | `error`、`warn`、`info` 或 `debug`。 |
| `HA_REDACT_LOCATION` | `true` | 屏蔽返回属性中的纬度、经度和 GPS 精度。 |
| `HA_SERVICES_CACHE_TTL_MS` | `600000` | 服务元数据缓存有效期，范围 10000–86400000 毫秒。无效值会停用实时发现。 |

布尔值接受 `true`、`false`、`1` 或 `0`。配置无效时返回 `config_invalid`，错误信息省略配置值。

## 工具

| 工具 | 必需参数 | 可选参数 |
|---|---|---|
| `ha_call_service` | `domain`、`service` | `body` |
| `ha_get_states` | 无 | `entity_id`、`domain`、`search`、`limit`、`offset`、`attributes` |
| `ha_lookup_service` | 无 | `domain`、`service`、`refresh` |

- `ha_call_service` 的 `body` 接收 JSON 对象。需要目标时，在对象内设置 `entity_id`。仍支持旧版 JSON 对象字符串。请求体最多 16 KiB、六层嵌套。获准的 dry-run 会返回预览，期间不向 HA 发请求。
- `ha_get_states` 传入 `entity_id` 时返回单个实体的摘要、`last_changed` 和脱敏属性。列表模式同时应用 `domain` 与不区分大小写的 `search`（最多 64 字符）。`limit` 默认 50（1–200），`offset` 默认 0，`attributes` 最多接受 20 个精确名称。列表只有在指定属性时才返回属性。较小且未筛选的列表保留原有格式与顺序。其他分页按实体 ID 排序，有后续条目时返回下一页偏移量。截断时标示省略字符数。
- `ha_lookup_service` 优先精确匹配，其次是不区分大小写的子串匹配，最多返回 25 条。静态字典包含 `light`、`switch`、`climate` 和 `shopping_list` 等域。查询结果显示当前写入策略，并标记内置禁止项。

服务查询通过配置的 HA 地址读取 `GET /api/services`。实时记录优先，静态字典补齐未覆盖的服务。获取失败时沿用已有缓存并标记 `source: stale`，没有缓存时使用静态字典。缓存只保存在内存中，最多 5000 条。普通查询在 TTL 到期后重新获取。距上次成功获取至少 30 秒后，`refresh: true` 可强制刷新。获取失败后单独退避 30 秒，普通查询和强制刷新均受此限制。写入拒绝和 dry-run 可使用已有的元数据提示，期间不会发起发现请求。

## 错误

工具失败返回 `isError: true` 和 JSON 错误码。协议失败使用 JSON-RPC 错误。

| 类型 | 错误码 |
|---|---|
| 入参与目标 | `invalid_argument`、`unsupported_argument`、`invalid_target`、`missing_target`、`unsupported_target`、`too_many_targets` |
| 配置 | `config_invalid` |
| 写入策略 | `policy_read_only`、`policy_hard_denied`、`policy_not_allowed`、`policy_target_not_allowed`、`rate_limited` |
| Home Assistant | `ha_auth_failed`、`ha_not_found`、`ha_bad_request`、`ha_server_error`、`ha_unreachable`、`ha_timeout`、`ha_redirect_blocked`、`response_too_large` |
| 意外故障 | `internal_error` |

## 从 1.x 迁移

将地址和令牌移入 MCP 服务进程的环境设置。逐次调用时附带凭证将返回 `unsupported_argument`。写入操作现在要求明确的允许列表。先用合成实体和 dry-run 确认规则是否符合预期。

```dotenv
HA_POLICY_MODE=allowlist
HA_ALLOW_ACTIONS=light.turn_on:light.test_lamp
HA_DRY_RUN=true
```

确认允许规则后，将 `HA_DRY_RUN` 设为 `false` 执行获准的写入。原工具名称继续适用。原先解析纯文本错误的客户端应迁移到 JSON 错误码。stdio 客户端调用工具前必须完成 `initialize`。

## 测试

在仓库目录运行 `npm test`。离线测试启动本地回环 mock，并为每个服务子进程显式设置合成配置。安装包不含测试；安装后请用 MCP 客户端确认初始化和工具发现。不要使用裸包名 `ha-mcp-server` 从 npm 安装；同名包不属于本项目，请使用本仓库固定提交。

## 已知限制

当前仅通过回环模拟验证，不代表真实 HA 或桌面客户端兼容性已验收。默认只读不限制工具可见的全部设备状态。需要停止使用时，先在 MCP 客户端移除此服务并重启客户端，再到 HA 撤销专用令牌。

服务器仅提供 stdio 传输。暂不支持需要 `return_response` 的服务，以及区域、设备、楼层或标签目标。服务元数据反映已获取的数据，具体参数与设备能力以对应 HA 实例为准。

## 许可证

MIT。Copyright (c) 2026 Andwey。[LICENSE](LICENSE)
