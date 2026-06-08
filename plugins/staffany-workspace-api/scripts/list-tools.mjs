#!/usr/bin/env node

import {
  getBundledToolDescriptors,
} from './mcp-server.mjs'

const tools = getBundledToolDescriptors()

console.log(
  JSON.stringify(
    tools.map((tool) => ({
      name: tool.name,
      method: tool.method,
      path: tool.path,
      operationId: tool.operationId,
    })),
    null,
    2,
  ),
)
