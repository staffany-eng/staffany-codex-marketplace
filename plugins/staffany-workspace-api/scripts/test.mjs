import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { WORKSPACE_TOOL_DESCRIPTORS } from './generated/workspace-tool-descriptors.mjs'
import {
  buildConnectionStatus,
  buildWorkspaceRequest,
  callWorkspaceTool,
  convertOpenApiToTools,
  DEFAULT_BASE_URL,
  formatToolError,
  getBundledToolDescriptors,
  redactToken,
  resolveRuntimeConfig,
  saveAndVerifyLocalConfig,
  STAFFANY_API_KEY_URL,
  WorkspaceMcpServer,
  writeStoredConfig,
  WorkspaceApiHttpError,
} from './mcp-server.mjs'

const WORKSPACE_TOOL_NAMES = [
  'workspace_get_compensation',
  'workspace_get_current_org',
  'workspace_get_day_offs',
  'workspace_get_me',
  'workspace_get_payroll',
  'workspace_get_sales',
  'workspace_get_shifts',
  'workspace_get_timesheets',
  'workspace_list_groups',
  'workspace_list_own_orgs',
  'workspace_list_roles',
  'workspace_list_sections',
  'workspace_list_staff',
]

const ALL_TOOL_NAMES = [
  'staffany_connection_status',
  'staffany_start_setup',
  ...WORKSPACE_TOOL_NAMES,
]

const fakeToken = (suffix) => `wks_${suffix}`

const makeOperation = ({ operationId, summary = 'summary', parameters, schema }) => ({
  operationId,
  summary,
  description: 'description',
  parameters,
  requestBody: schema
    ? {
        required: true,
        content: {
          'application/json': {
            schema,
          },
        },
      }
    : undefined,
})

test('OpenAPI conversion exposes only read-only Workspace API endpoints', () => {
  const spec = {
    paths: {
      '/workspace/v1/me': {
        get: makeOperation({ operationId: 'getWorkspaceV1Me' }),
      },
      '/workspace/v1/payroll': {
        post: makeOperation({
          operationId: 'postWorkspaceV1Payroll',
          schema: {
            type: 'object',
            properties: {
              payrunSelector: { type: 'object' },
            },
            required: ['payrunSelector'],
          },
        }),
      },
      '/workspace/v1/shifts/bulk-create': {
        post: makeOperation({ operationId: 'postWorkspaceV1ShiftsBulkCreate' }),
      },
      '/workspace/v1/dayOffs/assign': {
        post: makeOperation({ operationId: 'postWorkspaceV1DayOffsAssign' }),
      },
      '/workspace/v1/shiftSlots/{id}': {
        patch: makeOperation({ operationId: 'patchWorkspaceV1ShiftSlotsById' }),
      },
    },
  }

  const tools = convertOpenApiToTools(spec)
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['workspace_get_me', 'workspace_get_payroll'],
  )
})

test('request mapping handles POST JSON bodies', () => {
  const [descriptor] = convertOpenApiToTools({
    paths: {
      '/workspace/v1/payroll': {
        post: makeOperation({
          operationId: 'postWorkspaceV1Payroll',
          schema: {
            type: 'object',
            properties: {
              payrunSelector: { type: 'object' },
            },
            required: ['payrunSelector'],
          },
        }),
      },
    },
  })

  const request = buildWorkspaceRequest(
    descriptor,
    { payrunSelector: { month: 5, year: 2026 } },
    {
      baseUrl: 'https://kraken.example.com',
      token: fakeToken('secret'),
    },
  )

  assert.equal(request.url.toString(), 'https://kraken.example.com/workspace/v1/payroll')
  assert.equal(request.init.method, 'POST')
  assert.equal(request.init.headers.authorization, `Bearer ${fakeToken('secret')}`)
  assert.equal(request.init.body, '{"payrunSelector":{"month":5,"year":2026}}')
})

test('request mapping handles query parameters and path parameters', () => {
  const descriptor = {
    method: 'GET',
    path: '/workspace/v1/example/{id}',
    pathParameterNames: ['id'],
    queryParameterNames: ['from', 'sectionIds'],
  }

  const request = buildWorkspaceRequest(
    descriptor,
    { id: 'abc 123', from: '2026-05-01', sectionIds: ['s1', 's2'] },
    {
      baseUrl: 'https://kraken.example.com/',
      token: fakeToken('secret'),
    },
  )

  assert.equal(
    request.url.toString(),
    'https://kraken.example.com/workspace/v1/example/abc%20123?from=2026-05-01&sectionIds=s1&sectionIds=s2',
  )
  assert.equal(request.init.body, undefined)
})

test('HTTP errors preserve Workspace API status, code, message, and request id', async () => {
  const descriptor = {
    method: 'GET',
    path: '/workspace/v1/me',
    pathParameterNames: [],
    queryParameterNames: [],
  }
  const responseBody = {
    status: 403,
    code: 'insufficientPermission',
    message: 'Denied',
    requestId: 'req_123',
  }
  const fetchImpl = async () =>
    new Response(JSON.stringify(responseBody), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    })

  await assert.rejects(
    () =>
      callWorkspaceTool(
        descriptor,
        {},
        {
          baseUrl: 'https://kraken.example.com',
          token: fakeToken('secret'),
        },
        fetchImpl,
      ),
    (error) => {
      assert.equal(error instanceof WorkspaceApiHttpError, true)
      assert.equal(error.status, 403)
      assert.equal(error.code, 'insufficientPermission')
      assert.equal(error.message, 'Denied')
      assert.equal(error.requestId, 'req_123')
      return true
    },
  )

  const formatted = formatToolError(new WorkspaceApiHttpError(403, responseBody))
  assert.equal(formatted.isError, true)
  assert.match(formatted.content[0].text, /req_123/)
})

test('bundled Workspace API descriptors match the reviewed read-only catalog', () => {
  assert.deepEqual(
    WORKSPACE_TOOL_DESCRIPTORS.map((tool) => tool.name),
    WORKSPACE_TOOL_NAMES,
  )
  assert.deepEqual(
    getBundledToolDescriptors().map((tool) => tool.name),
    ALL_TOOL_NAMES,
  )
})

test('disconnected startup exposes setup/status and workspace tools without OpenAPI fetch', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'staffany-plugin-test-'))
  try {
    const server = new WorkspaceMcpServer({
      env: { HOME: tempDir, STAFFANY_WORKSPACE_API_DISABLE_BROWSER_OPEN: '1' },
      configPath: path.join(tempDir, 'missing-config.json'),
      fetchImpl: async () => {
        throw new Error('should not fetch when disconnected')
      },
    })

    const list = await server.handleRequest({ method: 'tools/list' })
    assert.deepEqual(
      list.tools.map((tool) => tool.name),
      ALL_TOOL_NAMES,
    )

    const status = await server.handleRequest({
      method: 'tools/call',
      params: { name: 'staffany_connection_status', arguments: {} },
    })
    const payload = JSON.parse(status.content[0].text)

    assert.equal(payload.connected, false)
    assert.equal(payload.staffAnyApiKeyUrl, STAFFANY_API_KEY_URL)
    assert.equal(payload.baseUrl, DEFAULT_BASE_URL)
    assert.doesNotMatch(JSON.stringify(payload), /wks_/)

    const me = await server.handleRequest({
      method: 'tools/call',
      params: { name: 'workspace_get_me', arguments: {} },
    })
    assert.equal(me.isError, true)
    assert.match(me.content[0].text, /local setup wizard/)
    assert.doesNotMatch(me.content[0].text, /wks_/)
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('local config read/write, env override precedence, and token redaction', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'staffany-plugin-test-'))
  try {
    const configPath = path.join(tempDir, '.staffany', 'codex-plugin', 'config.json')
    await writeStoredConfig(
      {
        baseUrl: 'https://local.example.com/',
        token: fakeToken('local_example_123456'),
      },
      {
        configPath,
        now: () => new Date('2026-06-06T00:00:00.000Z'),
      },
    )

    const localConfig = await resolveRuntimeConfig({ env: { HOME: tempDir }, configPath })
    assert.equal(localConfig.source, 'local')
    assert.equal(localConfig.config.baseUrl, 'https://local.example.com')
    assert.equal(localConfig.config.token, fakeToken('local_example_123456'))

    const stored = JSON.parse(await readFile(configPath, 'utf8'))
    assert.equal(stored.updatedAt, '2026-06-06T00:00:00.000Z')

    const envConfig = await resolveRuntimeConfig({
      env: {
        HOME: tempDir,
        STAFFANY_WORKSPACE_API_BASE_URL: 'https://env.example.com/',
        STAFFANY_WORKSPACE_API_TOKEN: fakeToken('env_example_abcdef'),
      },
      configPath,
    })
    assert.equal(envConfig.source, 'env')
    assert.equal(envConfig.config.baseUrl, 'https://env.example.com')
    assert.equal(envConfig.config.token, fakeToken('env_example_abcdef'))

    assert.equal(redactToken(fakeToken('1234567890abcdef')), 'wks_1234...cdef')
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('setup save verifies /workspace/v1/me before storing local config', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'staffany-plugin-test-'))
  try {
    const configPath = path.join(tempDir, 'config.json')
    const fetchCalls = []
    const fetchImpl = async (url, init) => {
      fetchCalls.push({ url: url.toString(), init })
      return new Response(
        JSON.stringify({
          data: {
            userId: 'user_1',
            name: 'Albert Yeoh',
            email: 'albert@example.com',
            organisation: {
              id: 'org_1',
              name: 'Burger Palace Orchard',
            },
            accessLevel: 'manager',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const result = await saveAndVerifyLocalConfig(
      {
        baseUrl: 'https://api.example.com/',
        token: fakeToken('customer_example_1234'),
      },
      {
        configPath,
        fetchImpl,
        now: () => new Date('2026-06-06T01:02:03.000Z'),
      },
    )

    assert.equal(result.message, 'Connected to Burger Palace Orchard as Albert Yeoh.')
    assert.equal(fetchCalls[0].url, 'https://api.example.com/workspace/v1/me')
    assert.equal(fetchCalls[0].init.headers.authorization, `Bearer ${fakeToken('customer_example_1234')}`)

    const stored = JSON.parse(await readFile(configPath, 'utf8'))
    assert.equal(stored.baseUrl, 'https://api.example.com')
    assert.equal(stored.token, fakeToken('customer_example_1234'))
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('bad token connection status maps Workspace API errors without leaking token', async () => {
  const responseBody = {
    status: 401,
    code: 'tokenInvalid',
    message: 'Token is invalid',
    requestId: 'req_bad_token',
  }
  const status = await buildConnectionStatus({
    configPath: '/tmp/staffany-config.json',
    config: {
      baseUrl: 'https://api.example.com',
      token: fakeToken('bad_example_123456'),
    },
    fetchImpl: async () =>
      new Response(JSON.stringify(responseBody), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
  })

  assert.equal(status.connected, false)
  assert.equal(status.error.status, 401)
  assert.equal(status.error.code, 'tokenInvalid')
  assert.equal(status.error.requestId, 'req_bad_token')
  assert.doesNotMatch(JSON.stringify(status), /bad_example/)
})

test('connected startup uses bundled descriptors without fetching OpenAPI', async () => {
  let openApiFetchCount = 0

  const fetchImpl = async (url) => {
    const requestUrl = url.toString()
    if (requestUrl.endsWith('/docs/openapi.json')) {
      openApiFetchCount += 1
      throw new Error('should not fetch OpenAPI during MCP startup or tools/list')
    }

    return new Response(JSON.stringify({ data: {} }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  const server = new WorkspaceMcpServer({
    config: {
      baseUrl: 'https://api.example.com',
      token: fakeToken('secret'),
    },
    fetchImpl,
  })

  const firstList = await server.handleRequest({ method: 'tools/list' })
  const secondList = await server.handleRequest({ method: 'tools/list' })

  assert.equal(openApiFetchCount, 0)
  assert.deepEqual(
    firstList.tools.map((tool) => tool.name),
    ALL_TOOL_NAMES,
  )
  assert.deepEqual(
    secondList.tools.map((tool) => tool.name),
    firstList.tools.map((tool) => tool.name),
  )
})

test('setup success enables workspace_get_me in the same server instance', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'staffany-plugin-test-'))
  try {
    const configPath = path.join(tempDir, 'config.json')
    const fetchCalls = []
    const server = new WorkspaceMcpServer({
      env: { HOME: tempDir, STAFFANY_WORKSPACE_API_DISABLE_BROWSER_OPEN: '1' },
      configPath,
      fetchImpl: async (url, init) => {
        fetchCalls.push({ url: url.toString(), init })
        return new Response(
          JSON.stringify({
            data: {
              userId: 'user_1',
              name: 'Albert Yeoh',
              organisation: {
                id: 'org_1',
                name: 'Burger Palace Orchard',
              },
              accessLevel: 'manager',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
      setupWizardLauncher: async () => {
        await writeStoredConfig(
          {
            baseUrl: 'https://api.example.com',
            token: fakeToken('saved_example_1234'),
          },
          {
            configPath,
            now: () => new Date('2026-06-06T02:03:04.000Z'),
          },
        )

        return {
          url: 'http://127.0.0.1:9999/',
          browserOpened: false,
          message: 'Connected to Burger Palace Orchard as Albert Yeoh.',
        }
      },
    })

    const listBeforeSetup = await server.handleRequest({ method: 'tools/list' })
    assert.deepEqual(
      listBeforeSetup.tools.map((tool) => tool.name),
      ALL_TOOL_NAMES,
    )

    const setup = await server.handleRequest({
      method: 'tools/call',
      params: {
        name: 'staffany_start_setup',
        arguments: { openBrowser: false },
      },
    })
    const setupPayload = JSON.parse(setup.content[0].text)
    assert.match(setupPayload.nextStep, /workspace_get_me/)
    assert.doesNotMatch(setupPayload.nextStep, /restart Codex/)

    const me = await server.handleRequest({
      method: 'tools/call',
      params: { name: 'workspace_get_me', arguments: {} },
    })
    const mePayload = JSON.parse(me.content[0].text)
    assert.equal(mePayload.data.organisation.name, 'Burger Palace Orchard')
    assert.equal(fetchCalls[0].url, 'https://api.example.com/workspace/v1/me')
    assert.equal(fetchCalls[0].init.headers.authorization, `Bearer ${fakeToken('saved_example_1234')}`)
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
})
