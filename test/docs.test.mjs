import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'
import { listDomains } from '../ha-service-dict.mjs'
import { CONFIG_VARIABLES } from '../lib/config.mjs'
import { ERROR_CODES } from '../lib/errors.mjs'
import { mcpClient } from './helpers/mcp-client.mjs'

const read = file => readFile(new URL('../' + file, import.meta.url), 'utf8')
const documents = await Promise.all(['README.md', 'README.en.md'].map(read))
const codes = text => [...text.matchAll(/\x60([a-zA-Z0-9_.]+)\x60/g)].map(match => match[1])

function tableRows(document, prefix) {
  return document.split(/\r?\n/).filter(line => line.startsWith('| \x60' + prefix))
}

test('T9-01 both configuration tables cover the exported variables', () => {
  for (const document of documents) {
    const variables = tableRows(document, 'HA_').map(row => codes(row)[0])
    assert.deepEqual(variables.sort(), [...CONFIG_VARIABLES].sort())
  }
})

test('T9-02 both READMEs cover the error catalog', () => {
  for (const document of documents) {
    const stated = new Set(codes(document))
    for (const code of ERROR_CODES) assert.ok(stated.has(code), 'Missing error code ' + code)
  }
})

test('T9-03 tool tables mirror schemas with no per-call credential claims', async t => {
  const child = mcpClient(t)
  const { result } = await child.request('tools/list')
  const actual = new Map(result.tools.map(tool => [tool.name, tool.inputSchema]))
  for (const document of documents) {
    const rows = tableRows(document, 'ha_')
    assert.equal(rows.length, actual.size)
    for (const row of rows) {
      const [, nameCell, requiredCell, optionalCell] = row.split('|')
      const [name] = codes(nameCell)
      const schema = actual.get(name)
      assert.ok(schema, name)
      assert.deepEqual(codes(requiredCell), schema.required)
      assert.deepEqual(codes(optionalCell).sort(),
        Object.keys(schema.properties).filter(key => !schema.required.includes(key)).sort())
      assert.ok(!/\b(?:url|token)\b/i.test(requiredCell + optionalCell))
    }
  }
})

test('T9-04 equivalent sections and dictionary domains stay in sync', () => {
  const headings = [
    ['运行要求', 'Requirements'], ['客户端配置', 'Client setup'],
    ['安全模型', 'Security model'], ['配置项', 'Configuration'],
    ['工具', 'Tools'], ['错误', 'Errors'], ['从 1.x 迁移', 'Migration from 1.x'],
    ['测试', 'Testing'], ['已知限制', 'Limitations'], ['许可证', 'License'],
  ]
  const domainSets = documents.map((document, index) => {
    const titles = document.split(/\r?\n/).filter(line => line.startsWith('## ')).map(line => line.slice(3))
    assert.deepEqual(titles, headings.map(pair => pair[index]))
    const lookup = document.split(/\r?\n/).find(line => line.startsWith('- \x60ha_lookup_service\x60'))
    assert.ok(lookup)
    const claimed = codes(lookup).filter(word => word !== 'ha_lookup_service')
    assert.ok(claimed.length > 0)
    for (const domain of claimed) assert.ok(listDomains().includes(domain), domain)
    return claimed.sort()
  })
  assert.deepEqual(domainSets[0], domainSets[1])
})

test('T9-05 npm includes all local modules and declares the documented runtime floor', async () => {
  const manifest = JSON.parse(await read('package.json'))
  assert.ok(manifest.files.includes('lib/'))
  assert.equal(manifest.version, '2.0.0')
  assert.equal(manifest.engines.node, '>=22')
  assert.equal(manifest.scripts.start, 'node ha-mcp-server.mjs')
  assert.equal(manifest.scripts.test, 'node --test')
  assert.equal(manifest.license, 'MIT')
  const directory = await readdir(new URL('../lib/', import.meta.url), { withFileTypes: true })
  const modules = directory.filter(entry => entry.isFile() && entry.name.endsWith('.mjs')).map(entry => entry.name)
  const expected = ['config', 'errors', 'ha-client', 'jsonrpc', 'logger', 'output', 'policy', 'ratelimit', 'redact', 'services-cache', 'states']
  for (const name of expected) assert.ok(modules.includes(name + '.mjs'), name)
  for (const file of modules) await import(new URL('../lib/' + file, import.meta.url))
  const ignores = new Set((await read('.gitignore')).split(/\r?\n/))
  for (const name of ['.env', '.env.*', '*.log', 'node_modules/', 'coverage/']) assert.ok(ignores.has(name), name)
  assert.match(await read('LICENSE'), /^MIT License\r?\n\r?\nCopyright \(c\) \[YEAR\] \[COPYRIGHT HOLDER\]/m)
})
