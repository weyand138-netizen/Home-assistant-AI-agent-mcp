import assert from 'node:assert/strict'
import test from 'node:test'
import { loadConfig } from '../lib/config.mjs'
import { createHaClient } from '../lib/ha-client.mjs'
import { createServicesCache } from '../lib/services-cache.mjs'
import { assertLoopbackUrl, TEST_TOKEN } from './helpers/fixtures.mjs'
import { mcpClient, mockMcp, toolError } from './helpers/mcp-client.mjs'
import { mockHa } from './helpers/mock-ha.mjs'

const custom = { domain: 'fixture_domain', service: 'test_action' }
const customAction = 'fixture_domain.test_action'
const lookup = 'ha_lookup_service'
const staticLight = { domain: 'light', service: 'turn_on' }

function fixture(description = 'Synthetic integration metadata', fields = {}) {
  return [{
    domain: custom.domain,
    services: { [custom.service]: { name: 'Fixture action', description, fields } },
  }]
}

function configFor(ha, env = {}) {
  assertLoopbackUrl(ha.url)
  return loadConfig({ HA_URL: ha.url, HA_TOKEN: TEST_TOKEN, ...env })
}

async function lookupText(child, args) {
  const result = await child.call(lookup, args)
  assert.ok(!result.isError)
  return result.content[0].text
}

function clockedCache(ha, { ttlMs = 600_000, now, onError } = {}) {
  const { config } = configFor(ha, { HA_SERVICES_CACHE_TTL_MS: String(ttlMs) })
  const client = createHaClient(config, { version: 'fixture' })
  return createServicesCache(client.getServices, {
    ttlMs: config.servicesCacheTtlMs,
    redaction: { token: TEST_TOKEN, redactLocation: true },
    now,
    onError,
  })
}

function routes(ha) {
  return ha.requests.map(request => request.method + ' ' + request.path)
}

test('T11-01 discovers custom services and merges the union at the fixed HA prefix', async t => {
  const { ha, child } = await mockMcp(t, {}, { prefix: '/fixture', reply: () => ({ json: fixture() }) })
  const live = await lookupText(child, custom)
  assert.match(live, /服务: fixture_domain\.test_action\nsource: live/)
  assert.match(live, /Synthetic integration metadata/)
  assert.match(live, /Metadata only: listing a service here does not mean it can be called/)
  const listing = await lookupText(child, {})
  assert.match(listing, /服务: fixture_domain\.test_action\nsource: live/)
  assert.match(listing, /服务: light\.turn_on\nsource: static/)
  assert.deepEqual(routes(ha), ['GET /fixture/api/services'])
  for (const args of [{ refresh: 'true' }, { refresh: 1 }]) {
    toolError(await child.call(lookup, args), 'invalid_argument')
  }
  toolError(await child.call(lookup, { url: ha.url, token: TEST_TOKEN, refresh: true }), 'unsupported_argument')
  assert.deepEqual(routes(ha), ['GET /fixture/api/services'])
})

test('T11-02 verifies TTL bounds and refetches an ordinary lookup at 10 seconds', async t => {
  let revision = 1
  const ha = await mockHa({ reply: () => ({ json: fixture('Revision ' + revision) }) })
  t.after(ha.close)
  assert.equal(configFor(ha).config.servicesCacheTtlMs, 600_000)
  for (const ttl of ['10000', '86400000']) {
    assert.equal(configFor(ha, { HA_SERVICES_CACHE_TTL_MS: ttl }).config.servicesCacheTtlMs, Number(ttl))
  }
  for (const ttl of ['9999', '86400001', '10000.5', 'fixture']) {
    const config = configFor(ha, { HA_SERVICES_CACHE_TTL_MS: ttl })
    assert.equal(config.config.servicesCacheTtlMs, null)
    assert.deepEqual(config.issues.map(issue => issue.variable), ['HA_SERVICES_CACHE_TTL_MS'])
  }

  let now = 0
  const cache = clockedCache(ha, { ttlMs: 10_000, now: () => now })
  const initial = await cache.get()
  assert.equal(initial.source, 'live')
  assert.equal(initial.entries.get(customAction).description, 'Revision 1')

  revision = 2
  now = 9_999
  const cached = await cache.get()
  assert.equal(cached.source, 'live')
  assert.equal(cached.entries.get(customAction).description, 'Revision 1')
  assert.equal(ha.requests.length, 1)

  now = 10_000
  const refreshed = await cache.get()
  assert.equal(refreshed.source, 'live')
  assert.equal(refreshed.entries.get(customAction).description, 'Revision 2')
  assert.deepEqual(routes(ha), ['GET /api/services', 'GET /api/services'])

  const isolated = await mockMcp(t, {
    HA_SERVICES_CACHE_TTL_MS: '9999', HA_POLICY_MODE: 'allowlist',
    HA_ALLOW_ACTIONS: 'light.turn_on:light.test_lamp',
  })
  assert.match(await lookupText(isolated.child, { ...staticLight, refresh: true }), /source: static/)
  assert.equal(isolated.ha.requests.length, 0)
  assert.ok(!(await isolated.child.call('ha_get_states', {})).isError)
  assert.ok(!(await isolated.child.call('ha_call_service', {
    ...staticLight, body: { entity_id: 'light.test_lamp' },
  })).isError)
  assert.deepEqual(routes(isolated.ha), ['GET /api/states', 'POST /api/services/light/turn_on'])
})

test('T11-03 manual refresh refetches after, and only after, the 30-second minimum', async t => {
  let revision = 1
  let now = 0
  const ha = await mockHa({ reply: () => ({ json: fixture('Revision ' + revision) }) })
  t.after(ha.close)
  const cache = clockedCache(ha, { ttlMs: 10_000, now: () => now })
  const description = ({ entries }) => entries.get(customAction).description
  assert.equal(description(await cache.get()), 'Revision 1')

  revision = 2
  now = 29_999
  const suppressed = await cache.get(true)
  assert.equal(suppressed.source, 'stale')
  assert.equal(description(suppressed), 'Revision 1')
  assert.equal(ha.requests.length, 1)
  now++
  assert.equal(description(await cache.get(true)), 'Revision 2')

  revision = 3
  assert.equal(description(await cache.get(true)), 'Revision 2')
  now += 1
  assert.equal(description(await cache.get(true)), 'Revision 2')
  assert.equal(ha.requests.length, 2)
})

test('T11-04 five concurrent lookup misses share one request and cancellation is waiter-local', async t => {
  const { ha, child } = await mockMcp(t, {}, { reply: () => ({ delayMs: 50, json: fixture() }) })
  const results = await Promise.all(Array.from({ length: 5 }, (_, i) => lookupText(child, { ...custom, refresh: i > 0 })))
  assert.ok(results.every(text => text.includes('source: live')))
  assert.deepEqual(routes(ha), ['GET /api/services'])

  const cache = clockedCache(ha)
  const cancelled = new AbortController()
  const abandoned = cache.get(false, { signal: cancelled.signal })
  const remaining = cache.get()
  const rejected = assert.rejects(abandoned, { name: 'AbortError' })
  cancelled.abort()
  await rejected
  assert.equal((await remaining).source, 'live')
  assert.equal(ha.requests.length, 2)
})

test('T11-05 failures use stale or static metadata and back off from failure completion', async t => {
  let now = 0
  let fail = false
  const errors = []
  const ha = await mockHa({
    reply() {
      if (!fail) return { json: fixture() }
      now += 2000
      return { status: 503, json: { message: TEST_TOKEN } }
    },
  })
  t.after(ha.close)
  const cache = clockedCache(ha, { ttlMs: 10_000, now: () => now, onError: code => errors.push(code) })
  assert.equal((await cache.get()).source, 'live')
  fail = true
  now = 10_000
  const stale = await cache.get()
  assert.equal(stale.source, 'stale')
  assert.equal(stale.entries.get(customAction).description, 'Synthetic integration metadata')
  assert.equal(stale.errorCode, 'ha_server_error')
  assert.deepEqual(errors, ['ha_server_error'])
  assert.equal(now, 12_000)
  now = 41_999
  assert.equal((await cache.get()).source, 'stale')
  assert.equal((await cache.get(true)).source, 'stale')
  assert.equal(ha.requests.length, 2)
  now++
  fail = false
  assert.equal((await cache.get()).source, 'live')
  assert.equal(ha.requests.length, 3)

  const cold = await mockMcp(t, {}, { reply: () => ({ status: 503, json: { message: TEST_TOKEN } }) })
  const unavailable = await lookupText(cold.child, { ...staticLight, refresh: true })
  assert.match(unavailable, /ha_server_error.*using static metadata/)
  assert.match(unavailable, /source: static/)
  await lookupText(cold.child, { ...staticLight, refresh: true })
  assert.deepEqual(routes(cold.ha), ['GET /api/services'])
  assert.ok(!cold.child.stdout.includes(TEST_TOKEN))

  let serverFails = false
  const server = await mockHa({
    reply: () => serverFails ? { status: 503 } : { json: fixture() },
  })
  t.after(server.close)
  const preload = String.raw`
    let time = 0
    Object.defineProperty(performance, 'now', { value: () => time })
    process.stdin.on('data', chunk => {
      const match = /"method":"notifications\/fixture_clock_(\d+)"/.exec(String(chunk))
      if (match) time = Number(match[1])
    })
  `
  const child = mcpClient(t, { HA_URL: server.url, HA_TOKEN: TEST_TOKEN }, { preload })
  assert.match(await lookupText(child, custom), /source: live/)
  serverFails = true
  child.raw('{"jsonrpc":"2.0","method":"notifications/fixture_clock_30000"}\n')
  await child.request('ping')
  const fallback = await lookupText(child, { ...custom, refresh: true })
  assert.match(fallback, /ha_server_error.*using stale metadata/)
  assert.match(fallback, /服务: fixture_domain\.test_action\nsource: stale/)
  assert.deepEqual(routes(server), ['GET /api/services', 'GET /api/services'])
})

test('T11-06 skips malformed metadata and enforces service, byte and output caps', async t => {
  const { child, ha } = await mockMcp(t, { HA_MAX_OUTPUT_CHARS: '1000' }, {
    reply: () => ({ json: [
      null, { domain: 'invalid domain', services: { skip_me: {} } },
      { domain: 'bad_group', services: [] },
      { domain: custom.domain, services: {
        test_action: {
          description: 'fixture Bearer ' + TEST_TOKEN + '\nrecord ' + 'x'.repeat(6000),
          target: { entity: [{ domain: ['light'] }] },
          fields: { sample: { example: 0 } },
        },
        secret_example: { fields: {
          access_token: { description: 'synthetic_attribute_secret', example: 'synthetic_hidden_example' },
          entity_picture: { example: '/fixture/image?token=synthetic_query' },
          latitude: { example: 37.25 },
          sample: { description: 'Valid field', example: false },
          invalid_field: { description: 123 },
        } },
        bad_entry: { description: 123 },
        broken_fields: { fields: [] },
        broken_target: { target: { entity: 'invalid' } },
        bad_value: 7,
        'bad-name': {},
      } },
    ] }),
  })
  const bounded = await lookupText(child, custom)
  assert.match(bounded, /source: live/)
  assert.match(bounded, /\[REDACTED\]/)
  assert.match(bounded, /truncated: \d+ characters omitted/)
  assert.ok(bounded.length <= 1000)
  const metadata = await lookupText(child, { domain: custom.domain, service: 'secret_example' })
  assert.match(metadata, /access_token.*\[REDACTED\]/)
  assert.match(metadata, /entity_picture.*\/fixture\/image/)
  assert.match(metadata, /latitude.*\[REDACTED\]/)
  assert.match(metadata, /sample.*false/)
  assert.doesNotMatch(metadata, /invalid_field|synthetic_attribute_secret|synthetic_hidden_example|synthetic_query|37\.25/)
  for (const service of ['bad_entry', 'broken_fields', 'broken_target', 'bad_value']) {
    assert.match(await lookupText(child, { domain: custom.domain, service }), /未找到匹配的服务/)
  }
  assert.deepEqual(routes(ha), ['GET /api/services'])
  assert.ok(!child.stdout.includes(TEST_TOKEN) && !child.stderr.includes(TEST_TOKEN))

  const many = await mockHa({ reply: () => ({ json: [{
    domain: custom.domain,
    services: Object.fromEntries(Array.from({ length: 5001 }, (_, i) => ['test_' + i, { name: 'Synthetic service' }])),
  }] }) })
  t.after(many.close)
  const capped = await clockedCache(many).get()
  assert.equal(capped.entries.size, 5000)
  assert.ok(capped.entries.has('fixture_domain.test_4999'))
  assert.ok(!capped.entries.has('fixture_domain.test_5000'))
  assert.deepEqual(routes(many), ['GET /api/services'])

  const oversize = await mockMcp(t, { HA_MAX_RESPONSE_BYTES: '65536' }, {
    reply: () => ({ json: fixture('z'.repeat(70_000)) }),
  })
  const fallback = await lookupText(oversize.child, staticLight)
  assert.match(fallback, /response_too_large.*using static metadata/)
  assert.match(fallback, /source: static/)
  assert.deepEqual(routes(oversize.ha), ['GET /api/services'])
})

test('T11-07 metadata cannot change authorization, required targets, dry run, or hard denials', async t => {
  const upstream = request => request.method === 'GET' ? { json: [
    { domain: custom.domain, services: {
      test_action: { target: { entity: [{ domain: ['light'] }] } },
      targeted: {},
      unlisted: {},
    } },
    { domain: 'homeassistant', services: { restart: { description: 'Synthetic overload' } } },
  ] } : undefined
  const policy = {
    HA_POLICY_MODE: 'allowlist',
    HA_ALLOW_ACTIONS: customAction + ',fixture_domain.targeted:light.test_lamp',
  }
  const { ha, child } = await mockMcp(t, policy, { reply: upstream })
  toolError(await child.call('ha_call_service', { domain: custom.domain, service: 'targeted' }), 'missing_target')
  assert.equal(ha.requests.length, 0)
  assert.match(await lookupText(child, { domain: custom.domain, service: 'unlisted' }), /source: live/)
  assert.deepEqual(routes(ha), ['GET /api/services'])

  toolError(await child.call('ha_call_service', { domain: custom.domain, service: 'unlisted' }), 'policy_not_allowed')
  const missing = toolError(await child.call('ha_call_service', {
    domain: custom.domain, service: 'targeted',
  }), 'missing_target')
  assert.equal(missing.details.advisory_needs_entity_id, false)
  assert.equal(missing.details.metadata_source, 'live')
  toolError(await child.call('ha_call_service', { domain: 'homeassistant', service: 'restart' }), 'policy_hard_denied')
  assert.deepEqual(routes(ha), ['GET /api/services'])

  assert.match(await lookupText(child, custom), /需要 entity_id: 是/)
  assert.ok(!(await child.call('ha_call_service', custom)).isError)
  assert.deepEqual(routes(ha), ['GET /api/services', 'POST /api/services/fixture_domain/test_action'])
  assert.deepEqual(JSON.parse(ha.requests[1].body), {})

  const dry = await mockMcp(t, { ...policy, HA_DRY_RUN: 'true' }, { reply: upstream })
  assert.equal(JSON.parse((await dry.child.call('ha_call_service', custom)).content[0].text).dry_run, true)
  assert.equal(dry.ha.requests.length, 0)
  await lookupText(dry.child, custom)
  assert.equal(JSON.parse((await dry.child.call('ha_call_service', custom)).content[0].text).dry_run, true)
  assert.deepEqual(routes(dry.ha), ['GET /api/services'])

  const readOnly = await mockMcp(t, {}, { reply: upstream })
  toolError(await readOnly.child.call('ha_call_service', custom), 'policy_read_only')
  assert.equal(readOnly.ha.requests.length, 0)
  await lookupText(readOnly.child, custom)
  toolError(await readOnly.child.call('ha_call_service', custom), 'policy_read_only')
  assert.deepEqual(routes(readOnly.ha), ['GET /api/services'])
})

test('T11-08 live fields win over a shared static service and static fills gaps', async t => {
  const { child, ha } = await mockMcp(t, {}, { reply: () => ({ json: [{
    domain: 'light',
    services: { turn_on: {
      description: 'Live description',
      fields: { entity_id: { required: true }, custom_level: { description: 'Instance field', example: 0 } },
    } },
  }] }) })
  const text = await lookupText(child, staticLight)
  assert.match(text, /服务: light\.turn_on\nsource: live/)
  assert.match(text, /Live description/)
  assert.match(text, /需要 entity_id: 是/)
  assert.match(text, /custom_level.*0/)
  assert.doesNotMatch(text, /brightness|source: static/)
  const gap = await lookupText(child, { domain: 'light', service: 'turn_off' })
  assert.match(gap, /服务: light\.turn_off\nsource: static/)
  assert.deepEqual(routes(ha), ['GET /api/services'])
})
