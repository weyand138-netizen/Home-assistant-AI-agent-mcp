import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

test('T10-01 validates YAML syntax, pins both actions and fixes the least-privilege test matrix', async () => {
  const text = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  // The non-comment body is JSON, a YAML subset that can be parsed without dependencies.
  const workflow = JSON.parse(text.replace(/^(?:#[^\r\n]*\r?\n)*/, ''))
  assert.deepEqual(Object.keys(workflow).sort(), ['jobs', 'name', 'on', 'permissions'])
  assert.deepEqual(workflow.on, { pull_request: null, push: { branches: ['main'] } })
  assert.deepEqual(workflow.permissions, { contents: 'read' })
  assert.deepEqual(Object.keys(workflow.jobs), ['test'])

  const job = workflow.jobs.test
  assert.deepEqual(Object.keys(job).sort(), ['runs-on', 'steps', 'strategy', 'timeout-minutes'])
  assert.equal(job['runs-on'], '$' + '{{ matrix.os }}')
  assert.equal(job['timeout-minutes'], 10)
  assert.deepEqual(job.strategy, {
    'fail-fast': false,
    matrix: {
      include: [
        { os: 'ubuntu-latest', node: '22' }, { os: 'ubuntu-latest', node: '24' },
        { os: 'ubuntu-latest', node: '26' }, { os: 'windows-latest', node: '24' },
      ],
    },
  })
  assert.equal(job.steps.length, 4)
  const [checkout, setupNode, syntax, tests] = job.steps
  assert.match(checkout.uses, /^actions\/checkout@[a-f0-9]{40}$/)
  assert.match(setupNode.uses, /^actions\/setup-node@[a-f0-9]{40}$/)
  assert.deepEqual(checkout, { uses: checkout.uses, with: { 'persist-credentials': false } })
  assert.deepEqual(setupNode, {
    uses: setupNode.uses, with: { 'node-version': '$' + '{{ matrix.node }}', 'package-manager-cache': false },
  })
  assert.deepEqual(Object.keys(syntax).sort(), ['name', 'run', 'shell'])
  assert.equal(syntax.shell, 'pwsh')
  assert.match(syntax.run, /git ls-files -- '\*\.mjs'/)
  assert.match(syntax.run, /node --check -- \$file/)
  assert.deepEqual(tests, { name: 'Run offline tests', env: { npm_config_offline: 'true' }, run: 'npm test' })
  assert.doesNotMatch(text, /pull_request_target|\$\{\{\s*secrets\.|\bnpm (?:ci|publish)\b/)
})
