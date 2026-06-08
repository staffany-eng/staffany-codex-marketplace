#!/usr/bin/env node

import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, readFile, writeFile, chmod } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { WORKSPACE_TOOL_DESCRIPTORS } from './generated/workspace-tool-descriptors.mjs'
import {
  READ_ONLY_ENDPOINTS,
  convertOpenApiToTools,
  sortToolDescriptors,
} from './workspace-openapi-tools.mjs'

export { READ_ONLY_ENDPOINTS, convertOpenApiToTools }

export const DEFAULT_BASE_URL = 'https://api.staffany.com'
export const STAFFANY_API_KEY_URL =
  'https://app.staffany.com/settings/others/workspace-api-keys'
export const WORKSPACE_API_KEY_SETTINGS_LABEL =
  'Settings > Account & Security > Workspace API Keys'
export const LOCAL_CONFIG_RELATIVE_PATH = ['.staffany', 'codex-plugin', 'config.json']

export const SETUP_TOOL_DESCRIPTORS = [
  {
    name: 'staffany_connection_status',
    description:
      'Check whether StaffAny is connected, verify /workspace/v1/me when credentials are configured, and return safe setup metadata without exposing the token.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'staffany_start_setup',
    description:
      'Start a local StaffAny setup wizard. Use this when StaffAny is not connected; the wizard links to Workspace API Keys and stores the token locally after verifying /workspace/v1/me.',
    inputSchema: {
      type: 'object',
      properties: {
        baseUrl: {
          type: 'string',
          description:
            'Optional Workspace API base URL. Defaults to https://api.staffany.com.',
        },
        openBrowser: {
          type: 'boolean',
          description:
            'Open the local setup wizard in the default browser. Defaults to true.',
        },
      },
      additionalProperties: false,
    },
  },
]

const SETUP_TOOL_NAMES = new Set(SETUP_TOOL_DESCRIPTORS.map((tool) => tool.name))
export const getBundledToolDescriptors = () =>
  sortToolDescriptors([...SETUP_TOOL_DESCRIPTORS, ...WORKSPACE_TOOL_DESCRIPTORS])

const DEFAULT_PROTOCOL_VERSION = '2024-11-05'

export class WorkspaceApiHttpError extends Error {
  constructor(status, responseBody, fallbackText) {
    const message =
      responseBody?.message ||
      responseBody?.error ||
      fallbackText ||
      `Workspace API request failed with status ${status}`
    super(message)
    this.name = 'WorkspaceApiHttpError'
    this.status = status
    this.code = responseBody?.code
    this.requestId = responseBody?.requestId
    this.responseBody = responseBody
  }
}

class JsonRpcError extends Error {
  constructor(code, message, data) {
    super(message)
    this.name = 'JsonRpcError'
    this.code = code
    this.data = data
  }
}

export class StaffAnyConfigError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'StaffAnyConfigError'
    this.details = details
  }
}

export const getDefaultConfigPath = (env = process.env) =>
  path.join(env.HOME || homedir(), ...LOCAL_CONFIG_RELATIVE_PATH)

export const normalizeBaseUrl = (baseUrl) => baseUrl.trim().replace(/\/+$/, '')

const workspaceUrl = (baseUrl, endpointPath) =>
  new URL(endpointPath, `${normalizeBaseUrl(baseUrl)}/`)

export const readConfigFromEnv = (env = process.env) => {
  const baseUrl = env.STAFFANY_WORKSPACE_API_BASE_URL?.trim()
  const token = env.STAFFANY_WORKSPACE_API_TOKEN?.trim()
  const missing = []

  if (!baseUrl) {
    missing.push('STAFFANY_WORKSPACE_API_BASE_URL')
  }
  if (!token) {
    missing.push('STAFFANY_WORKSPACE_API_TOKEN')
  }
  if (missing.length > 0) {
    throw new StaffAnyConfigError(
      `Missing required environment variable(s): ${missing.join(', ')}`,
      { missing },
    )
  }

  return {
    baseUrl: normalizeBaseUrl(baseUrl),
    token,
  }
}

export const readStoredConfig = async ({ configPath = getDefaultConfigPath() } = {}) => {
  let raw

  try {
    raw = await readFile(configPath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return undefined
    }
    throw new StaffAnyConfigError(`Unable to read StaffAny config at ${configPath}`, {
      configPath,
      cause: error instanceof Error ? error.message : String(error),
    })
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new StaffAnyConfigError(`StaffAny config at ${configPath} is not valid JSON`, {
      configPath,
    })
  }

  const baseUrl =
    typeof parsed.baseUrl === 'string' && parsed.baseUrl.trim()
      ? normalizeBaseUrl(parsed.baseUrl)
      : ''
  const token =
    typeof parsed.token === 'string' && parsed.token.trim() ? parsed.token.trim() : ''
  const missing = []

  if (!baseUrl) {
    missing.push('baseUrl')
  }
  if (!token) {
    missing.push('token')
  }
  if (missing.length > 0) {
    throw new StaffAnyConfigError(
      `StaffAny config at ${configPath} is missing ${missing.join(', ')}`,
      { configPath, missing },
    )
  }

  return {
    baseUrl,
    token,
    updatedAt: parsed.updatedAt,
  }
}

export const writeStoredConfig = async (
  { baseUrl = DEFAULT_BASE_URL, token },
  { configPath = getDefaultConfigPath(), now = () => new Date() } = {},
) => {
  const normalizedBaseUrl = normalizeBaseUrl(baseUrl || DEFAULT_BASE_URL)
  const trimmedToken = token?.trim()

  if (!trimmedToken) {
    throw new StaffAnyConfigError('Workspace API token is required')
  }
  if (!trimmedToken.startsWith('wks_')) {
    throw new StaffAnyConfigError('Workspace API token must start with wks_')
  }

  const directory = path.dirname(configPath)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await chmodBestEffort(directory, 0o700)

  const payload = {
    baseUrl: normalizedBaseUrl,
    token: trimmedToken,
    updatedAt: now().toISOString(),
  }

  await writeFile(configPath, `${JSON.stringify(payload, null, 2)}\n`, {
    mode: 0o600,
  })
  await chmodBestEffort(configPath, 0o600)

  return {
    baseUrl: normalizedBaseUrl,
    token: trimmedToken,
    updatedAt: payload.updatedAt,
  }
}

const chmodBestEffort = async (targetPath, mode) => {
  try {
    await chmod(targetPath, mode)
  } catch {
    // Some filesystems do not support POSIX permissions. The config still works.
  }
}

export const resolveRuntimeConfig = async ({
  env = process.env,
  configPath = getDefaultConfigPath(env),
} = {}) => {
  const envBaseUrl = env.STAFFANY_WORKSPACE_API_BASE_URL?.trim()
  const envToken = env.STAFFANY_WORKSPACE_API_TOKEN?.trim()

  if (envBaseUrl || envToken) {
    const missing = []
    if (!envBaseUrl) {
      missing.push('STAFFANY_WORKSPACE_API_BASE_URL')
    }
    if (!envToken) {
      missing.push('STAFFANY_WORKSPACE_API_TOKEN')
    }

    if (missing.length > 0) {
      return {
        connected: false,
        source: 'env',
        configPath,
        baseUrl: envBaseUrl ? normalizeBaseUrl(envBaseUrl) : DEFAULT_BASE_URL,
        error: {
          message: `Environment override is incomplete. Missing ${missing.join(', ')}.`,
          missing,
        },
      }
    }

    return {
      connected: true,
      source: 'env',
      configPath,
      config: {
        baseUrl: normalizeBaseUrl(envBaseUrl),
        token: envToken,
      },
    }
  }

  try {
    const storedConfig = await readStoredConfig({ configPath })
    if (!storedConfig) {
      return {
        connected: false,
        source: 'none',
        configPath,
        baseUrl: DEFAULT_BASE_URL,
      }
    }

    return {
      connected: true,
      source: 'local',
      configPath,
      config: storedConfig,
    }
  } catch (error) {
    if (error instanceof StaffAnyConfigError) {
      return {
        connected: false,
        source: 'local',
        configPath,
        baseUrl: DEFAULT_BASE_URL,
        error: {
          message: error.message,
          details: error.details,
        },
      }
    }

    throw error
  }
}

export const redactToken = (token) => {
  if (!token) {
    return undefined
  }

  const trimmed = token.trim()
  if (trimmed.length <= 12) {
    return `${trimmed.slice(0, 4)}...`
  }

  return `${trimmed.slice(0, 8)}...${trimmed.slice(-4)}`
}

export const fetchOpenApiSpec = async (baseUrl, fetchImpl = globalThis.fetch) => {
  const response = await fetchImpl(workspaceUrl(baseUrl, '/docs/openapi.json'))
  if (!response.ok) {
    throw new WorkspaceApiHttpError(response.status, await parseResponseBody(response), undefined)
  }

  return await response.json()
}

const parseResponseBody = async (response) => {
  const text = await response.text()
  if (!text) {
    return undefined
  }

  try {
    return JSON.parse(text)
  } catch {
    return { message: text }
  }
}

export const buildWorkspaceRequest = (descriptor, args, config) => {
  const requestArgs = args || {}
  let endpointPath = descriptor.path

  for (const name of descriptor.pathParameterNames || []) {
    if (requestArgs[name] === undefined || requestArgs[name] === null) {
      throw new Error(`Missing required path parameter: ${name}`)
    }
    endpointPath = endpointPath.replace(`{${name}}`, encodeURIComponent(String(requestArgs[name])))
  }

  const url = workspaceUrl(config.baseUrl, endpointPath)
  for (const name of descriptor.queryParameterNames || []) {
    const value = requestArgs[name]
    if (value === undefined || value === null) {
      continue
    }
    appendQueryValue(url, name, value)
  }

  const headers = {
    accept: 'application/json',
    authorization: `Bearer ${config.token}`,
  }
  const init = {
    method: descriptor.method,
    headers,
  }

  if (descriptor.requestBodySchema) {
    headers['content-type'] = 'application/json'
    init.body = JSON.stringify(buildRequestBody(descriptor, requestArgs))
  }

  return { url, init }
}

const appendQueryValue = (url, name, value) => {
  if (Array.isArray(value)) {
    for (const item of value) {
      appendQueryValue(url, name, item)
    }
    return
  }

  url.searchParams.append(
    name,
    typeof value === 'object' ? JSON.stringify(value) : String(value),
  )
}

const buildRequestBody = (descriptor, args) => {
  const schema = descriptor.requestBodySchema
  if (!(schema?.type === 'object' && schema.properties)) {
    return args.body
  }

  const parameterNames = new Set([
    ...(descriptor.pathParameterNames || []),
    ...(descriptor.queryParameterNames || []),
  ])
  const propertyNames = Object.keys(schema.properties)
  const body = {}

  for (const name of propertyNames) {
    if (args[name] !== undefined) {
      body[name] = args[name]
    }
  }

  if (propertyNames.length === 0 || schema.additionalProperties === true) {
    for (const [name, value] of Object.entries(args)) {
      if (!parameterNames.has(name) && body[name] === undefined) {
        body[name] = value
      }
    }
  }

  return body
}

export const callWorkspaceTool = async (descriptor, args, config, fetchImpl = globalThis.fetch) => {
  const { url, init } = buildWorkspaceRequest(descriptor, args, config)
  const response = await fetchImpl(url, init)
  const responseBody = await parseResponseBody(response)

  if (!response.ok) {
    throw new WorkspaceApiHttpError(response.status, responseBody, undefined)
  }

  return responseBody
}

export const fetchWorkspaceMe = async (config, fetchImpl = globalThis.fetch) =>
  await callWorkspaceTool(
    {
      method: 'GET',
      path: '/workspace/v1/me',
      pathParameterNames: [],
      queryParameterNames: [],
    },
    {},
    config,
    fetchImpl,
  )

export const extractConnectionIdentity = (meResponse) => {
  const data = meResponse?.data && typeof meResponse.data === 'object' ? meResponse.data : meResponse
  const organisation =
    data?.organisation || data?.organization || data?.orgInfo || data?.organisationDetails || {}

  return {
    userId: data?.userId || data?.user?.id || data?.userDetails?.id,
    userName: data?.name || data?.user?.name || data?.userDetails?.name || data?.displayName,
    email: data?.email || data?.user?.email || data?.userDetails?.email,
    organisationId:
      organisation?.id || data?.organisationId || data?.organizationId || data?.orgId,
    organisationName:
      organisation?.name ||
      organisation?.displayName ||
      data?.organisationName ||
      data?.organizationName ||
      data?.orgName,
    accessLevel: data?.accessLevel,
  }
}

const connectionMessage = (identity) => {
  const org = identity.organisationName || identity.organisationId || 'the current organisation'
  const user = identity.userName || identity.email || identity.userId || 'the current user'
  return `Connected to ${org} as ${user}.`
}

const setupMetadata = ({ configPath, baseUrl = DEFAULT_BASE_URL }) => ({
  staffAnyApiKeyUrl: STAFFANY_API_KEY_URL,
  workspaceApiKeySettings: WORKSPACE_API_KEY_SETTINGS_LABEL,
  baseUrl,
  configPath,
  notes: [
    'Generate a Workspace API Key for the current organisation.',
    'Workspace API Keys are visible to Owner and Manager users only when workspaceApiKeysEnabled is enabled.',
    'Paste the key into the local setup wizard, not into Codex chat.',
  ],
})

export const startDetachedSetupWizard = async ({
  baseUrl = DEFAULT_BASE_URL,
  configPath = getDefaultConfigPath(),
  env = process.env,
  openBrowser = true,
  timeoutMs = 10_000,
} = {}) => {
  const scriptPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'setup-wizard.mjs')
  const childEnv = {
    PATH: process.env.PATH,
    HOME: env.HOME || process.env.HOME || homedir(),
    TMPDIR: process.env.TMPDIR,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    STAFFANY_WORKSPACE_API_DISABLE_BROWSER_OPEN:
      env.STAFFANY_WORKSPACE_API_DISABLE_BROWSER_OPEN || '',
    STAFFANY_WORKSPACE_API_SETUP_BASE_URL: normalizeBaseUrl(baseUrl || DEFAULT_BASE_URL),
    STAFFANY_WORKSPACE_API_SETUP_CONFIG_PATH: configPath,
    STAFFANY_WORKSPACE_API_SETUP_OPEN_BROWSER: openBrowser ? '1' : '0',
    STAFFANY_WORKSPACE_API_SETUP_KEEPALIVE_MS:
      env.STAFFANY_WORKSPACE_API_SETUP_KEEPALIVE_MS || '',
  }

  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      detached: true,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    let buffer = ''
    let settled = false

    const cleanup = () => {
      clearTimeout(timer)
      child.stdout?.destroy()
      child.unref()
    }

    const settle = (callback, value) => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      callback(value)
    }

    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGTERM')
      } catch {
        child.kill('SIGTERM')
      }
      settle(reject, new Error('Timed out while starting StaffAny setup wizard'))
    }, timeoutMs)

    child.once('error', (error) => settle(reject, error))
    child.once('exit', (code) => {
      if (!settled) {
        settle(
          reject,
          new Error(`StaffAny setup wizard exited before it was ready (code ${code ?? 'unknown'})`),
        )
      }
    })
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      const newlineIndex = buffer.indexOf('\n')
      if (newlineIndex === -1) {
        return
      }

      const line = buffer.slice(0, newlineIndex).trim()
      try {
        const payload = JSON.parse(line)
        if (payload?.error) {
          settle(reject, new Error(payload.error))
          return
        }
        settle(resolve, payload)
      } catch (error) {
        settle(reject, error)
      }
    })
  })
}

export const buildConnectionStatus = async ({
  env = process.env,
  configPath = getDefaultConfigPath(env),
  fetchImpl = globalThis.fetch,
  config,
} = {}) => {
  const runtime = config
    ? { connected: true, source: 'provided', configPath, config }
    : await resolveRuntimeConfig({ env, configPath })

  if (!runtime.config) {
    return {
      connected: false,
      source: runtime.source,
      message:
        runtime.error?.message ||
        'StaffAny is not connected yet. Start setup to create and verify a Workspace API key.',
      error: runtime.error,
      ...setupMetadata({ configPath: runtime.configPath || configPath, baseUrl: runtime.baseUrl }),
    }
  }

  try {
    const me = await fetchWorkspaceMe(runtime.config, fetchImpl)
    const identity = extractConnectionIdentity(me)

    return {
      connected: true,
      source: runtime.source,
      message: connectionMessage(identity),
      identity,
      baseUrl: runtime.config.baseUrl,
      configPath: runtime.configPath || configPath,
      staffAnyApiKeyUrl: STAFFANY_API_KEY_URL,
      workspaceApiKeySettings: WORKSPACE_API_KEY_SETTINGS_LABEL,
      me,
    }
  } catch (error) {
    return {
      connected: false,
      source: runtime.source,
      message: 'StaffAny is configured but verification failed.',
      error: workspaceErrorPayload(error),
      ...setupMetadata({
        configPath: runtime.configPath || configPath,
        baseUrl: runtime.config.baseUrl,
      }),
    }
  }
}

const workspaceErrorPayload = (error) => {
  if (error instanceof WorkspaceApiHttpError) {
    return Object.fromEntries(
      Object.entries({
        status: error.status,
        code: error.code,
        message: error.message,
        requestId: error.requestId,
      }).filter(([, value]) => value !== undefined),
    )
  }

  return {
    message: error instanceof Error ? error.message : String(error),
  }
}

export const saveAndVerifyLocalConfig = async (
  { baseUrl = DEFAULT_BASE_URL, token },
  { configPath = getDefaultConfigPath(), fetchImpl = globalThis.fetch, now } = {},
) => {
  const config = {
    baseUrl: normalizeBaseUrl(baseUrl || DEFAULT_BASE_URL),
    token: token?.trim(),
  }

  if (!config.token) {
    throw new StaffAnyConfigError('Workspace API token is required')
  }
  if (!config.token.startsWith('wks_')) {
    throw new StaffAnyConfigError('Workspace API token must start with wks_')
  }

  const me = await fetchWorkspaceMe(config, fetchImpl)
  const storedConfig = await writeStoredConfig(config, { configPath, now })
  const identity = extractConnectionIdentity(me)

  return {
    connected: true,
    message: connectionMessage(identity),
    identity,
    baseUrl: storedConfig.baseUrl,
    configPath,
    me,
  }
}

export const formatToolResult = (value) => ({
  content: [
    {
      type: 'text',
      text: JSON.stringify(value, null, 2),
    },
  ],
  structuredContent: value && typeof value === 'object' ? value : { value },
})

export const formatToolError = (error) => {
  if (error instanceof WorkspaceApiHttpError) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify(workspaceErrorPayload(error), null, 2),
        },
      ],
    }
  }

  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: error instanceof Error ? error.message : String(error),
      },
    ],
  }
}

export class LocalSetupWizard {
  constructor({ configPath, fetchImpl, env }) {
    this.configPath = configPath
    this.fetchImpl = fetchImpl
    this.env = env
    this.server = undefined
    this.url = undefined
  }

  async start({ baseUrl = DEFAULT_BASE_URL, openBrowser = true } = {}) {
    if (!this.server) {
      this.server = createServer((request, response) => {
        this.handleRequest(request, response, baseUrl).catch((error) => {
          writeHtmlResponse(response, 500, renderErrorPage(error))
        })
      })

      await new Promise((resolve, reject) => {
        this.server.once('error', reject)
        this.server.listen(0, '127.0.0.1', resolve)
      })

      const address = this.server.address()
      this.url = `http://127.0.0.1:${address.port}/`
    }

    const browserOpened =
      openBrowser && this.env.STAFFANY_WORKSPACE_API_DISABLE_BROWSER_OPEN !== '1'
        ? await openExternalUrl(this.url)
        : false

    return {
      url: this.url,
      browserOpened,
      staffAnyApiKeyUrl: STAFFANY_API_KEY_URL,
      workspaceApiKeySettings: WORKSPACE_API_KEY_SETTINGS_LABEL,
      configPath: this.configPath,
      baseUrl,
      message:
        'StaffAny is not connected yet. Open the local setup wizard, generate a Workspace API Key in StaffAny, and paste the key into the wizard.',
    }
  }

  close() {
    if (!this.server) {
      return
    }

    this.server.close()
    this.server = undefined
    this.url = undefined
  }

  async handleRequest(request, response, defaultBaseUrl) {
    const requestUrl = new URL(request.url || '/', 'http://127.0.0.1')

    if (request.method === 'GET' && requestUrl.pathname === '/') {
      writeHtmlResponse(response, 200, renderSetupPage({ defaultBaseUrl }))
      return
    }

    if (request.method === 'POST' && requestUrl.pathname === '/save') {
      const form = await readForm(request)
      const baseUrl = form.get('baseUrl')?.toString() || defaultBaseUrl
      const token = form.get('token')?.toString() || ''

      try {
        const result = await saveAndVerifyLocalConfig(
          { baseUrl, token },
          { configPath: this.configPath, fetchImpl: this.fetchImpl },
        )
        writeHtmlResponse(response, 200, renderSuccessPage(result))
      } catch (error) {
        writeHtmlResponse(
          response,
          error instanceof StaffAnyConfigError ? 400 : 502,
          renderSetupPage({
            defaultBaseUrl: baseUrl,
            error: workspaceErrorPayload(error).message,
          }),
        )
      }
      return
    }

    writeHtmlResponse(response, 404, renderErrorPage(new Error('Not found')))
  }
}

const readForm = async (request) => {
  const chunks = []
  for await (const chunk of request) {
    chunks.push(chunk)
  }
  const body = Buffer.concat(chunks).toString('utf8')
  return new URLSearchParams(body)
}

const writeHtmlResponse = (response, status, body) => {
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  })
  response.end(body)
}

const openExternalUrl = async (url) => {
  const platform = process.platform
  const command =
    platform === 'darwin' ? 'open' : platform === 'win32' ? 'cmd' : 'xdg-open'
  const args =
    platform === 'darwin'
      ? [url]
      : platform === 'win32'
        ? ['/c', 'start', '', url]
        : [url]

  try {
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
    })
    child.once('error', () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}

export const renderSetupPage = ({ defaultBaseUrl = DEFAULT_BASE_URL, error } = {}) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Connect StaffAny</title>
    <style>
      :root { color-scheme: light; font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
      body { margin: 0; background: #f6f7f9; color: #17202a; }
      main { max-width: 720px; margin: 48px auto; padding: 0 24px; }
      section { background: #fff; border: 1px solid #d8dee8; border-radius: 8px; padding: 28px; box-shadow: 0 12px 28px rgba(20, 36, 56, 0.08); }
      h1 { margin: 0 0 12px; font-size: 28px; line-height: 1.2; }
      p, li { line-height: 1.55; color: #354052; }
      ol { padding-left: 22px; }
      a { color: #0b5cad; font-weight: 600; }
      label { display: block; margin: 18px 0 6px; font-weight: 700; }
      input { width: 100%; box-sizing: border-box; height: 42px; border: 1px solid #b9c2cf; border-radius: 6px; padding: 0 12px; font: inherit; }
      button { margin-top: 22px; height: 42px; border: 0; border-radius: 6px; padding: 0 18px; background: #143b5f; color: #fff; font-weight: 700; cursor: pointer; }
      .note { background: #eef6ff; border: 1px solid #b8dbff; border-radius: 6px; padding: 12px 14px; }
      .error { background: #fff0f0; border: 1px solid #ffb4b4; color: #8a1f1f; border-radius: 6px; padding: 12px 14px; }
      .muted { color: #657386; font-size: 14px; }
    </style>
  </head>
  <body>
    <main>
      <section>
        <h1>Connect StaffAny</h1>
        <p>StaffAny is not connected yet. Generate a Workspace API Key for your current organisation, then paste it into this local setup page.</p>
        ${error ? `<div class="error">${escapeHtml(error)}</div>` : ''}
        <ol>
          <li>Open <a href="${STAFFANY_API_KEY_URL}" target="_blank" rel="noreferrer">StaffAny Workspace API Keys</a>.</li>
          <li>Go to ${escapeHtml(WORKSPACE_API_KEY_SETTINGS_LABEL)} if you navigate manually.</li>
          <li>Click Generate Key and copy the key while it is shown.</li>
          <li>Paste it below. Do not paste it into Codex chat, docs, tickets, or spreadsheets.</li>
        </ol>
        <p class="note">Workspace API Keys are visible to Owner and Manager users only when workspaceApiKeysEnabled is enabled for the organisation.</p>
        <form method="post" action="/save">
          <label for="baseUrl">Workspace API base URL</label>
          <input id="baseUrl" name="baseUrl" value="${escapeHtml(defaultBaseUrl)}" autocomplete="off">
          <label for="token">Workspace API Key</label>
          <input id="token" name="token" type="password" placeholder="wks_..." autocomplete="off" autofocus>
          <button type="submit">Connect StaffAny</button>
        </form>
        <p class="muted">The key is verified with /workspace/v1/me, then stored in a local config file on this computer.</p>
      </section>
    </main>
  </body>
</html>`

const renderSuccessPage = (result) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>StaffAny Connected</title>
    <style>
      body { margin: 0; background: #f6f7f9; color: #17202a; font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
      main { max-width: 680px; margin: 64px auto; padding: 0 24px; }
      section { background: #fff; border: 1px solid #d8dee8; border-radius: 8px; padding: 28px; box-shadow: 0 12px 28px rgba(20, 36, 56, 0.08); }
      h1 { margin: 0 0 12px; font-size: 28px; }
      p { line-height: 1.55; color: #354052; }
      .success { background: #effaf2; border: 1px solid #a4dfb0; color: #175d28; border-radius: 6px; padding: 12px 14px; font-weight: 700; }
      .muted { color: #657386; font-size: 14px; }
    </style>
  </head>
  <body>
    <main>
      <section>
        <h1>StaffAny Connected</h1>
        <p class="success">${escapeHtml(result.message)}</p>
        <p>You can close this page and return to Codex.</p>
        <p class="muted">Config saved at ${escapeHtml(result.configPath)}.</p>
      </section>
    </main>
  </body>
</html>`

const renderErrorPage = (error) => `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>StaffAny Setup Error</title></head>
  <body><h1>StaffAny Setup Error</h1><p>${escapeHtml(error instanceof Error ? error.message : String(error))}</p></body>
</html>`

const escapeHtml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')

export class WorkspaceMcpServer {
  constructor({
    config,
    env = process.env,
    configPath = getDefaultConfigPath(env),
    fetchImpl = globalThis.fetch,
    setupWizardLauncher = startDetachedSetupWizard,
  } = {}) {
    this.staticConfig = config
    this.env = env
    this.configPath = configPath
    this.fetchImpl = fetchImpl
    this.setupWizardLauncher = setupWizardLauncher
    this.startupToolCatalogPromise = this.loadStartupToolCatalog()
    this.setupWizard = new LocalSetupWizard({ configPath, fetchImpl, env })
  }

  async resolveConfig() {
    if (this.staticConfig) {
      return {
        connected: true,
        source: 'provided',
        configPath: this.configPath,
        config: this.staticConfig,
      }
    }

    return await resolveRuntimeConfig({
      env: this.env,
      configPath: this.configPath,
    })
  }

  async loadStartupToolCatalog() {
    return {
      descriptors: getBundledToolDescriptors(),
    }
  }

  async getStartupToolCatalog() {
    return await this.startupToolCatalogPromise
  }

  async getToolDescriptors() {
    return (await this.getStartupToolCatalog()).descriptors
  }

  async handleRequest(message) {
    switch (message.method) {
      case 'initialize':
        return {
          protocolVersion: message.params?.protocolVersion || DEFAULT_PROTOCOL_VERSION,
          capabilities: {
            tools: {
              listChanged: false,
            },
          },
          serverInfo: {
            name: 'staffany-workspace-api',
            version: '0.1.0',
          },
          instructions:
            'Read-only StaffAny tools. If StaffAny is not connected, use staffany_connection_status and staffany_start_setup. Never ask the user to paste a Workspace API key into chat. Always call workspace_get_me before org-scoped reporting. Tokens are single-organisation beta bearer tokens. Workspace tools are visible before setup but require configured credentials at call time.',
        }
      case 'ping':
        return {}
      case 'tools/list': {
        const descriptors = await this.getToolDescriptors()
        return {
          tools: descriptors.map((descriptor) => ({
            name: descriptor.name,
            description: descriptor.description,
            inputSchema: descriptor.inputSchema,
          })),
        }
      }
      case 'tools/call': {
        const toolName = message.params?.name
        const args = message.params?.arguments || {}

        if (SETUP_TOOL_NAMES.has(toolName)) {
          return await this.handleSetupTool(toolName, args)
        }

        const descriptors = await this.getToolDescriptors()
        const descriptor = descriptors.find((tool) => tool.name === toolName)
        if (!descriptor) {
          throw new JsonRpcError(
            -32602,
            `Unknown tool: ${toolName || ''}. StaffAny may not be connected; call staffany_start_setup first.`,
          )
        }

        const runtime = await this.resolveConfig()
        if (!runtime.config) {
          return formatToolError(
            new StaffAnyConfigError(
              'StaffAny is not connected yet. Call staffany_start_setup and paste the Workspace API key into the local setup wizard.',
            ),
          )
        }

        try {
          const result = await callWorkspaceTool(
            descriptor,
            args,
            runtime.config,
            this.fetchImpl,
          )
          return formatToolResult(result)
        } catch (error) {
          return formatToolError(error)
        }
      }
      default:
        throw new JsonRpcError(-32601, `Method not found: ${message.method}`)
    }
  }

  async handleSetupTool(toolName, args) {
    if (toolName === 'staffany_connection_status') {
      return formatToolResult(
        await buildConnectionStatus({
          env: this.env,
          configPath: this.configPath,
          fetchImpl: this.fetchImpl,
          config: this.staticConfig,
        }),
      )
    }

    const runtime = await this.resolveConfig()
    if (runtime.config) {
      const status = await buildConnectionStatus({
        env: this.env,
        configPath: this.configPath,
        fetchImpl: this.fetchImpl,
        config: runtime.config,
      })
      if (status.connected) {
        return formatToolResult(status)
      }
    }

    const setupResult = await this.setupWizardLauncher({
      configPath: this.configPath,
      env: this.env,
      fetchImpl: this.fetchImpl,
      baseUrl: args.baseUrl || runtime.config?.baseUrl || runtime.baseUrl || DEFAULT_BASE_URL,
      openBrowser: args.openBrowser !== false,
    })

    return formatToolResult({
      ...setupResult,
      nextStep:
        'After the wizard says StaffAny is connected, return to Codex and call workspace_get_me to verify the current organisation.',
    })
  }

  close() {
    this.setupWizard.close()
  }
}

class StdioTransport {
  constructor({ input = process.stdin, output = process.stdout, onMessage }) {
    this.input = input
    this.output = output
    this.onMessage = onMessage
    this.buffer = Buffer.alloc(0)
  }

  start() {
    this.input.on('data', (chunk) => this.receive(chunk))
  }

  receive(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk])

    while (true) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n')
      if (headerEnd === -1) {
        return
      }

      const header = this.buffer.subarray(0, headerEnd).toString('utf8')
      const lengthMatch = header.match(/content-length:\s*(\d+)/i)
      if (!lengthMatch) {
        throw new Error('Invalid MCP frame: missing Content-Length header')
      }

      const bodyLength = Number(lengthMatch[1])
      const messageEnd = headerEnd + 4 + bodyLength
      if (this.buffer.length < messageEnd) {
        return
      }

      const body = this.buffer.subarray(headerEnd + 4, messageEnd).toString('utf8')
      this.buffer = this.buffer.subarray(messageEnd)
      this.onMessage(JSON.parse(body))
    }
  }

  send(message) {
    const body = JSON.stringify(message)
    this.output.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`)
  }
}

export const startServer = ({ config, env = process.env, configPath, input, output, fetchImpl } = {}) => {
  const server = new WorkspaceMcpServer({ config, env, configPath, fetchImpl })
  let transport

  transport = new StdioTransport({
    input,
    output,
    onMessage: async (message) => {
      const isNotification = message.id === undefined || message.id === null
      if (isNotification && message.method) {
        return
      }

      try {
        const result = await server.handleRequest(message)
        transport.send({ jsonrpc: '2.0', id: message.id, result })
      } catch (error) {
        transport.send({
          jsonrpc: '2.0',
          id: message.id,
          error: {
            code: error.code || -32603,
            message: error.message || 'Internal error',
            data: error.data,
          },
        })
      }
    },
  })

  transport.start()
  return { server, transport }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  startServer()
}
