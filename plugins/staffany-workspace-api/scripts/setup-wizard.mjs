#!/usr/bin/env node

import {
  DEFAULT_BASE_URL,
  getDefaultConfigPath,
  LocalSetupWizard,
  normalizeBaseUrl,
} from './mcp-server.mjs'

const keepAliveMs = Number(process.env.STAFFANY_WORKSPACE_API_SETUP_KEEPALIVE_MS || 15 * 60 * 1000)
const baseUrl = normalizeBaseUrl(
  process.env.STAFFANY_WORKSPACE_API_SETUP_BASE_URL || DEFAULT_BASE_URL,
)
const configPath =
  process.env.STAFFANY_WORKSPACE_API_SETUP_CONFIG_PATH || getDefaultConfigPath(process.env)
const openBrowser =
  process.env.STAFFANY_WORKSPACE_API_SETUP_OPEN_BROWSER !== '0' &&
  process.env.STAFFANY_WORKSPACE_API_DISABLE_BROWSER_OPEN !== '1'

const wizard = new LocalSetupWizard({
  configPath,
  env: process.env,
})

const closeAndExit = (code = 0) => {
  wizard.close()
  process.exit(code)
}

process.once('SIGTERM', () => closeAndExit(0))
process.once('SIGINT', () => closeAndExit(0))

try {
  const result = await wizard.start({ baseUrl, openBrowser })
  process.stdout.write(`${JSON.stringify({ ...result, pid: process.pid })}\n`)
  setTimeout(() => closeAndExit(0), keepAliveMs).unref()
} catch (error) {
  process.stdout.write(
    `${JSON.stringify({
      error: error instanceof Error ? error.message : String(error),
    })}\n`,
  )
  closeAndExit(1)
}
