**English** | [简体中文](README.md)

# Home Assistant MCP Server

A dependency-free MCP stdio server for reading Home Assistant entity state and making explicitly authorized service calls.

## Requirements

Use Node.js 22 or newer. Node.js 18 and 20 are end-of-life and untested. Live state reads and service calls require a configured HA endpoint and access token. Static service lookup works without HA configuration. [Node.js release status](https://nodejs.org/en/about/previous-releases)

## Client setup

Run `node ha-mcp-server.mjs` directly from the checkout. Do not use plain `npm start` as the MCP launch command: npm's banner can contaminate stdout, which must carry only JSON-RPC. Configure an MCP client to launch the process with its own environment. This example uses synthetic values for a loopback test endpoint.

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

## Security model

- Set the trusted HA endpoint and token in the MCP server process environment. The server fixes the upstream origin from that configuration, rejects redirects, and redacts secrets in output and stderr logs. Request and response bodies stay out of logs. Treat tool output as untrusted data. Never paste a real token into an AI chat, pass it as a tool argument, or commit it to the repository. If you shared a real token in a chat, revoke it in Home Assistant and create a replacement.
- Writes default to `read-only`, including with dry-run enabled. In `allowlist` mode, every target in a call must pass the same server-side decision. A policy denial means the client should neither retry nor seek a workaround.
- `HA_ALLOW_ACTIONS` is a comma-separated list of `domain.service:entity_id` exact rules, `domain.service:domain.*` same-domain wildcards for lower-risk services, or `domain.service` rules for calls with no target. Example `light.turn_on:light.test_lamp,light.turn_off:light.*,shopping_list.add_item`.
- Built-in hard denials apply even when an allowlist names the action. High-risk domains such as lock, alarm, cover, automation and camera require exact entity rules. Target domains count as well as service domains. Device, area, floor, label and nested targets are rejected, as are broad selectors such as `all`.
- The write policy governs service calls. State reads follow the access of the configured HA user and remain bounded and redacted. Use a dedicated HA user with the least permissions available. Live, cached and static service metadata are advisory. Server policy independently decides write permission and required targets.
- Prefer HTTPS. Plain HTTP without an override is accepted for loopback, private or link-local IPs, IPv6 unique-local addresses, single-label hostnames and names ending in `.local`, `.lan` or `.home.arpa`. This check uses the configured hostname text. Enable the override only for a trusted HTTP endpoint.

## Configuration

| Variable | Default | Accepted values or effect |
|---|---|---|
| `HA_URL` | Required for live calls | HTTP(S) URL with optional path prefix. User info, query and fragment are rejected. |
| `HA_TOKEN` | Required for live calls | Raw token, 1–4096 printable ASCII characters after trimming, without internal whitespace or a Bearer prefix. |
| `HA_ALLOW_INSECURE_HTTP` | `false` | Allow a trusted plain HTTP endpoint outside the default host classes. |
| `HA_TIMEOUT_MS` | `30000` | 1000–120000 ms per upstream attempt, including time queued. |
| `HA_POLICY_MODE` | `read-only` | `read-only` or `allowlist`. `strict` is an alias of `allowlist`. |
| `HA_ALLOW_ACTIONS` | Empty | Up to 200 comma-separated rules, each at most 120 characters. |
| `HA_DRY_RUN` | `false` | Preview authorized service calls without an upstream request. |
| `HA_MAX_TARGETS` | `5` | 1–25 distinct targets per call. |
| `HA_MAX_CALLS_PER_MINUTE` | `30` | 1–600 admitted write attempts per rolling minute. |
| `HA_MAX_OUTPUT_CHARS` | `20000` | State and service lookup output cap, 1000–100000 characters. |
| `HA_MAX_RESPONSE_BYTES` | `8388608` | HA response cap, 65536–33554432 bytes. |
| `HA_LOG_LEVEL` | `info` | `error`, `warn`, `info` or `debug`. |
| `HA_REDACT_LOCATION` | `true` | Mask latitude, longitude and GPS accuracy in returned attributes. |
| `HA_SERVICES_CACHE_TTL_MS` | `600000` | Service metadata TTL, 10000–86400000 ms. Invalid values disable live discovery. |

Boolean values accept `true`, `false`, `1` or `0`. Invalid server configuration is reported as `config_invalid` without exposing values.

## Tools

| Tool | Required parameters | Optional parameters |
|---|---|---|
| `ha_call_service` | `domain`, `service` | `body` |
| `ha_get_states` | None | `entity_id`, `domain`, `search`, `limit`, `offset`, `attributes` |
| `ha_lookup_service` | None | `domain`, `service`, `refresh` |

- `ha_call_service` takes a JSON object in `body`, with `entity_id` inside it when a target is needed. It also accepts a legacy JSON object string. The body is capped at 16 KiB and six nesting levels. A permitted dry run describes the action without contacting HA.
- `ha_get_states` with `entity_id` returns one summary, `last_changed` and redacted attributes. List mode combines `domain` and case-insensitive `search` (up to 64 characters) using AND. `limit` defaults to 50 (1–200), `offset` defaults to 0, and `attributes` takes up to 20 exact names. List attributes are opt-in. Small unfiltered lists retain their legacy format and order. Other pages are ordered by entity ID and report the next offset if more rows remain. Truncated results include the omitted character count.
- `ha_lookup_service` uses exact matches first, then case-insensitive substring matches, with up to 25 results. The static catalog covers domains such as `light`, `switch`, `climate` and `shopping_list`. Lookup identifies the active write policy mode and labels built-in denials.

Lookup reads `GET /api/services` at the configured HA endpoint. Live entries take precedence and the static catalog fills gaps. When a fetch fails, the previous snapshot is labeled `source: stale`, with static results as the fallback if no snapshot exists. The in-memory cache holds up to 5,000 services. Ordinary lookups refetch when the TTL expires. `refresh: true` can force a fetch once 30 seconds have elapsed since the last successful fetch. A failed fetch starts a separate 30-second backoff that applies to both kinds of lookup. Denied and dry-run writes may use existing metadata for hints and make no discovery requests.

## Errors

Tool failures return `isError: true` with a JSON error code. Protocol failures use JSON-RPC errors.

| Category | Codes |
|---|---|
| Input and targets | `invalid_argument`, `unsupported_argument`, `invalid_target`, `missing_target`, `unsupported_target`, `too_many_targets` |
| Configuration | `config_invalid` |
| Write policy | `policy_read_only`, `policy_hard_denied`, `policy_not_allowed`, `policy_target_not_allowed`, `rate_limited` |
| Home Assistant | `ha_auth_failed`, `ha_not_found`, `ha_bad_request`, `ha_server_error`, `ha_unreachable`, `ha_timeout`, `ha_redirect_blocked`, `response_too_large` |
| Unexpected failure | `internal_error` |

## Migration from 1.x

Move the endpoint and token into server process settings. Per-call credential arguments return `unsupported_argument`. Service writes now need an explicit allowlist. Start with synthetic entities in dry-run mode to confirm the rule you intend.

```dotenv
HA_POLICY_MODE=allowlist
HA_ALLOW_ACTIONS=light.turn_on:light.test_lamp
HA_DRY_RUN=true
```

Set `HA_DRY_RUN=false` when the authorized rule is ready for use. Keep the tool names when migrating. Clients that parsed the old text errors should use JSON error codes, and stdio clients must complete `initialize` before calling tools.

## Testing

Run `npm test` from the checkout. The offline suite starts local loopback mocks and gives each server subprocess explicit synthetic configuration. The package does not ship the test suite; to check an installation, confirm MCP initialization and tool discovery in your client. Do not install the bare name `ha-mcp-server` from npm: that package belongs to another project. Use a pinned commit from this repository.

## Limitations

Verification uses loopback mocks; this is not a compatibility claim for live HA instances or desktop clients. Read-only mode does not limit all device state visible to the tool. To stop using the server, remove it from your MCP client and restart the client, then revoke its dedicated token in HA.

The server uses stdio only. Services that require `return_response` and area, device, floor, or label targets are unsupported. Service metadata reflects the data already fetched. Available parameters and device capabilities depend on the HA instance.

## License

MIT. Copyright (c) 2026 Andwey. [LICENSE](LICENSE)
