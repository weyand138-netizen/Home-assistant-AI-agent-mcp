#!/usr/bin/env node

// Home Assistant MCP server over stdio. HA credentials come from the server environment.

import { readFileSync } from 'node:fs'
import { formatServiceInfo, lookupService, mergeServiceCatalog, searchServices } from './ha-service-dict.mjs'
import { isIdentifier, loadConfig } from './lib/config.mjs'
import { HaMcpError, toToolResult } from './lib/errors.mjs'
import { createHaClient } from './lib/ha-client.mjs'
import { isRecord, JsonRpcError, startJsonRpc } from './lib/jsonrpc.mjs'
import { createLogger } from './lib/logger.mjs'
import { truncateText } from './lib/output.mjs'
import { checkWriteMode, createPolicy, isHardDenied } from './lib/policy.mjs'
import { createWriteLimiter } from './lib/ratelimit.mjs'
import { redactAttributes, redactString } from './lib/redact.mjs'
import { createServicesCache } from './lib/services-cache.mjs'
import { formatStates, stateOptions, stateProperties } from './lib/states.mjs'
import { extractTargets, parseServiceBody, withCheckedTargets } from './lib/targets.mjs'

const {
  config, issues, writePolicy, policyIssues, unknown, logLevel, redactLocation, redactionToken, maxOutputChars,
} = loadConfig(process.env)
const redaction = { token: redactionToken, redactLocation }
const log = createLogger({ level: logLevel, redaction })
const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
const supportedVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
let initialized = false
const haClient = config ? createHaClient(config, { version, log }) : null
const servicesCache = config && config.servicesCacheTtlMs !== null
  ? createServicesCache(haClient.getServices, {
    ttlMs: config.servicesCacheTtlMs,
    redaction,
    onError: (code, context) => log('warn', 'error', { ...context, code }),
  })
  : null
const evaluatePolicy = createPolicy(writePolicy.allowActions)
const writeLimiter = createWriteLimiter(writePolicy.maxCallsPerMinute)
const invalidMode = policyIssues.some(({ variable }) => variable === 'HA_POLICY_MODE')

// ============================================================
// 工具定义
// ============================================================

const HA_CALL_SERVICE_TOOL = {
  name: 'ha_call_service',
  description: '调用服务端允许的 Home Assistant 服务。写操作默认关闭\nCall an explicitly authorized Home Assistant service.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      domain: {
        type: 'string',
        description: '服务 domain，如 light、switch、climate、shopping_list 等',
      },
      service: {
        type: 'string',
        description: '服务名称，如 turn_on、add_item、set_temperature 等',
      },
      body: {
        type: 'object',
        description: '服务数据对象，目标放在 entity_id 字段中，如 {"entity_id":"light.test_lamp","brightness":255}',
      },
    },
    required: ['domain', 'service'],
  },
}

const HA_GET_STATES_TOOL = {
  name: 'ha_get_states',
  annotations: { readOnlyHint: true },
  description: '读取 Home Assistant 实体状态，可按域或关键词筛选并分页\nRead filtered, paginated Home Assistant entity states.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: stateProperties,
    required: [],
  },
}

const HA_LOOKUP_SERVICE_TOOL = {
  name: 'ha_lookup_service',
  annotations: { readOnlyHint: true },
  description: '按域和服务名称搜索 Home Assistant 服务元数据\nSearch live, cached or static Home Assistant service metadata.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      domain: {
        type: 'string',
        description: '域或域名称片段，如 light、switch',
      },
      service: {
        type: 'string',
        description: '服务名称或名称片段，如 turn_on、add_item',
      },
      refresh: { type: 'boolean', description: '请求刷新服务元数据，受刷新间隔限制' },
    },
    required: [],
  },
}

function textContent(text) {
  return { type: 'text', text }
}

// ============================================================
// 协议处理器
// ============================================================

const tools = [HA_CALL_SERVICE_TOOL, HA_GET_STATES_TOOL, HA_LOOKUP_SERVICE_TOOL]

function handleRequest(method, params, context) {
  if (method === 'tools/call' && !initialized) {
    throw new JsonRpcError(-32600, 'Server not initialized')
  }
  if (params !== undefined && !isRecord(params)
    && ['initialize', 'ping', 'tools/list', 'tools/call'].includes(method)) {
    throw new JsonRpcError(-32602, 'Invalid params')
  }

  switch (method) {
    case 'initialize': {
      const requested = params?.protocolVersion
      if (typeof requested !== 'string') throw new JsonRpcError(-32602, 'protocolVersion must be a string')
      initialized = true
      return {
        protocolVersion: supportedVersions.includes(requested) ? requested : supportedVersions[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'ha-mcp-server', version },
        instructions: 'Current Home Assistant policy mode: ' + writePolicy.policyMode
          + '. Do not retry or work around blocked actions.',
      }
    }
    case 'ping':
      return {}
    case 'tools/list':
      return { tools }
    case 'tools/call': {
      const { name, arguments: args = {} } = params ?? {}
      if (typeof name !== 'string' || !name.length || !isRecord(args)) {
        throw new JsonRpcError(-32602, 'Invalid tool name or arguments')
      }
      const tool = tools.find(candidate => candidate.name === name)
      if (!tool) throw new JsonRpcError(-32602, 'Unknown tool')
      return handleToolsCall(tool, args, { ...context, tool: name })
    }
    default:
      throw new JsonRpcError(-32601, 'Method not found')
  }
}

function matchesArgument(type, value) {
  if (type === 'array') return Array.isArray(value)
  if (type === 'integer') return Number.isSafeInteger(value)
  return typeof value === type
}

async function handleToolsCall(tool, args, context) {
  const { name } = tool
  log('info', 'tool_call', context)

  try {
    if (Object.hasOwn(args, 'url') || Object.hasOwn(args, 'token')) {
      throw new HaMcpError('unsupported_argument')
    }
    if (name === 'ha_call_service' && Object.hasOwn(args, 'entity_id')) {
      throw new HaMcpError('invalid_argument', { hint: 'put entity_id inside body' })
    }

    const { properties, required } = tool.inputSchema
    if (required.some(key => !Object.hasOwn(args, key))
      || Object.keys(args).some(key => !Object.hasOwn(properties, key)
        || (key !== 'body' && !matchesArgument(properties[key].type, args[key])))) {
      throw new HaMcpError('invalid_argument')
    }

    let result
    if (name === 'ha_call_service') {
      result = await executeHaCallService(args, context)
    }
    else if (name === 'ha_get_states') {
      if (!config) throw invalidConfig()
      result = await executeHaGetStates(args, context)
    }
    else {
      result = await executeHaLookupService(args, context)
    }
    return { content: [textContent(result)] }
  }
  catch (error) {
    if (context.signal.aborted) return
    const failure = error instanceof HaMcpError ? error : new HaMcpError('internal_error')
    log('warn', 'error', { ...context, code: failure.code })
    return toToolResult(failure, redaction)
  }
}

// ============================================================
// 工具执行函数
// ============================================================

function invalidConfig() {
  return new HaMcpError('config_invalid', { details: { issues } })
}

async function executeHaCallService(args, context) {
  const body = parseServiceBody(args.body)
  const { domain, service } = args
  if (!isIdentifier(domain) || !isIdentifier(service)) throw new HaMcpError('invalid_argument')

  const action = domain + '.' + service
  const decision = { ...context, service: action }
  const { policyMode, maxTargets, dryRun } = writePolicy
  let outbound
  try {
    if (invalidMode) throw invalidConfig()
    checkWriteMode(policyMode, action)
    const targets = extractTargets(body, maxTargets)
    decision.entity_ids = targets.ids
    if (policyIssues.length) throw invalidConfig()
    evaluatePolicy(action, targets)
    outbound = withCheckedTargets(body, targets.ids)

    if (!dryRun) {
      const retryAfter = writeLimiter.retryAfter()
      if (retryAfter) throw new HaMcpError('rate_limited', { details: { retry_after_s: retryAfter } })
    }
    if (!config) throw invalidConfig()
    if (!dryRun) writeLimiter.record()
  }
  catch (error) {
    if (error instanceof HaMcpError) {
      if (error.code === 'missing_target') addEntityHint(error, domain, service)
      log('warn', 'policy_decision', { ...decision, code: error.code })
    }
    throw error
  }

  log('info', 'policy_decision', { ...decision, code: dryRun ? 'dry_run' : 'allowed' })
  if (dryRun) {
    return JSON.stringify({
      ok: true,
      dry_run: true,
      would_call: redactString(action, redaction.token),
      entity_ids: decision.entity_ids.map(id => redactString(id, redaction.token)),
    })
  }

  const result = await haClient.callService(domain, service, outbound, context)
  if (result === null || (Array.isArray(result) && result.length === 0)) {
    return redactString('已成功调用 ' + action + '。', redaction.token)
  }
  return JSON.stringify(redactAttributes(result, redaction), null, 2)
}

function addEntityHint(error, domain, service) {
  const cached = servicesCache?.peek()
  const entry = cached?.entries?.get(domain + '.' + service)
  const info = entry ?? lookupService(domain, service)
  if (info) {
    error.details = {
      ...error.details,
      advisory_needs_entity_id: info.needsEntityId,
      metadata_source: entry ? cached.source : 'static',
    }
  }
}

async function executeHaGetStates(args, context) {
  const options = stateOptions(args)
  const data = await haClient.getStates(options.entityId, context)
  return formatStates(data, options, redaction, config.maxOutputChars)
}

async function executeHaLookupService({ domain = '', service = '', refresh = false }, context) {
  const domainQuery = domain.toLowerCase()
  const serviceQuery = service.toLowerCase()
  if (!/^[a-z0-9_]*$/.test(domainQuery) || !/^[a-z0-9_]*$/.test(serviceQuery)) {
    throw new HaMcpError('invalid_argument')
  }

  const metadata = await servicesCache?.get(refresh, context) ?? { source: 'static' }
  const matches = searchServices(domainQuery, serviceQuery, mergeServiceCatalog(metadata))
  const lines = [
    '服务端策略模式: ' + writePolicy.policyMode,
    'Metadata only: listing a service here does not mean it can be called; calls are governed by server policy.',
  ]
  if (metadata.errorCode) lines.push('Live metadata unavailable (' + metadata.errorCode + '); using ' + metadata.source + ' metadata.')
  if (matches.length === 0) lines.push('未找到匹配的服务。')
  let text = lines.join('\n')
  let shown = 0
  const omitted = count => count > 0 ? '\n\n' + count + ' more matches omitted.' : ''
  for (const info of matches.slice(0, 25)) {
    const action = info.domain + '.' + info.service
    const tag = isHardDenied(action) ? ' [blocked_by_server_policy]' : ''
    const block = '\n\n' + redactString(formatServiceInfo(info, tag), redaction.token)
    const footer = omitted(matches.length - shown - 1)
    if (text.length + block.length + footer.length > maxOutputChars) {
      if (shown === 0) {
        text += truncateText(block, maxOutputChars - text.length - footer.length)
        shown++
      }
      break
    }
    text += block
    shown++
  }
  return text + omitted(matches.length - shown)
}

// ============================================================
// 启动信息
// ============================================================

startJsonRpc({
  dispatch: handleRequest,
  log,
  isSafeId: id => typeof id !== 'string' || redactString(id, redaction.token) === id,
})

if (config) {
  log('info', 'startup', { mode: config.policyMode, rule_count: config.allowActions.length, host: config.host })
  if (issues.length) log('warn', 'config_warning', { variables: issues.map(issue => issue.variable) })
}
else {
  log('error', 'error', { code: 'config_invalid', variables: issues.map(issue => issue.variable) })
}
if (unknown.length) log('warn', 'config_warning', { variables: unknown })
