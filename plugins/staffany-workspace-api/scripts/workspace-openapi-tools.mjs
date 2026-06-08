export const READ_ONLY_ENDPOINTS = [
  ['get', '/workspace/v1/me', 'workspace_get_me'],
  ['get', '/workspace/v1/groups', 'workspace_list_groups'],
  ['get', '/workspace/v1/orgs/own', 'workspace_list_own_orgs'],
  ['get', '/workspace/v1/orgs/current', 'workspace_get_current_org'],
  ['get', '/workspace/v1/sections', 'workspace_list_sections'],
  ['get', '/workspace/v1/roles', 'workspace_list_roles'],
  ['get', '/workspace/v1/staff', 'workspace_list_staff'],
  ['post', '/workspace/v1/timesheets', 'workspace_get_timesheets'],
  ['post', '/workspace/v1/shifts', 'workspace_get_shifts'],
  ['post', '/workspace/v1/compensation', 'workspace_get_compensation'],
  ['post', '/workspace/v1/payroll', 'workspace_get_payroll'],
  ['post', '/workspace/v1/dayOffs', 'workspace_get_day_offs'],
  ['get', '/workspace/v1/sales', 'workspace_get_sales'],
]

const READ_ONLY_BY_KEY = new Map(
  READ_ONLY_ENDPOINTS.map(([method, endpointPath, toolName]) => [
    `${method.toLowerCase()} ${endpointPath}`,
    toolName,
  ]),
)

export const sortToolDescriptors = (descriptors) =>
  [...descriptors].sort((left, right) => left.name.localeCompare(right.name))

export const convertOpenApiToTools = (spec) => {
  const descriptors = []

  for (const [endpointPath, pathItem] of Object.entries(spec.paths || {})) {
    for (const [method, operation] of Object.entries(pathItem || {})) {
      const operationKey = `${method.toLowerCase()} ${endpointPath}`
      const toolName = READ_ONLY_BY_KEY.get(operationKey)
      if (!toolName) {
        continue
      }

      descriptors.push(createToolDescriptor({ method, endpointPath, operation, toolName }))
    }
  }

  return sortToolDescriptors(descriptors)
}

export const validateWorkspaceToolDescriptors = (
  descriptors,
  { readOnlyEndpoints = READ_ONLY_ENDPOINTS } = {},
) => {
  const toolNames = new Set(descriptors.map((descriptor) => descriptor.name))
  const missing = readOnlyEndpoints
    .map(([, endpointPath, toolName]) => ({ endpointPath, toolName }))
    .filter(({ toolName }) => !toolNames.has(toolName))

  if (missing.length > 0) {
    throw new Error(
      `OpenAPI spec is missing allowlisted Workspace API tool(s): ${missing
        .map(({ toolName, endpointPath }) => `${toolName} (${endpointPath})`)
        .join(', ')}`,
    )
  }

  return descriptors
}

const createToolDescriptor = ({ method, endpointPath, operation, toolName }) => {
  const parameters = Array.isArray(operation.parameters) ? operation.parameters : []
  const pathParameters = parameters.filter((parameter) => parameter.in === 'path')
  const queryParameters = parameters.filter((parameter) => parameter.in === 'query')
  const requestBodySchema =
    operation.requestBody?.content?.['application/json']?.schema ||
    operation.requestBody?.content?.['application/json; charset=utf-8']?.schema
  const inputSchema = buildInputSchema({
    parameters,
    requestBodyRequired: Boolean(operation.requestBody?.required),
    requestBodySchema,
  })

  return {
    name: toolName,
    description: buildDescription({ method, endpointPath, operation }),
    inputSchema,
    method: method.toUpperCase(),
    path: endpointPath,
    operationId: operation.operationId,
    pathParameterNames: pathParameters.map((parameter) => parameter.name),
    queryParameterNames: queryParameters.map((parameter) => parameter.name),
    requestBodySchema,
  }
}

const buildDescription = ({ method, endpointPath, operation }) => {
  const pieces = [
    operation.summary,
    operation.description,
    `Workspace API operation: ${method.toUpperCase()} ${endpointPath}`,
    operation.operationId ? `OpenAPI operationId: ${operation.operationId}` : undefined,
  ].filter(Boolean)

  return pieces.join('\n\n')
}

const buildInputSchema = ({ parameters, requestBodyRequired, requestBodySchema }) => {
  const inputSchema = {
    type: 'object',
    properties: {},
    required: [],
    additionalProperties: false,
  }

  for (const parameter of parameters) {
    inputSchema.properties[parameter.name] = parameter.schema || { type: 'string' }
    if (parameter.required) {
      inputSchema.required.push(parameter.name)
    }
  }

  if (requestBodySchema) {
    if (requestBodySchema.type === 'object' && requestBodySchema.properties) {
      for (const [name, schema] of Object.entries(requestBodySchema.properties)) {
        inputSchema.properties[name] = schema
      }
      for (const name of requestBodySchema.required || []) {
        if (!inputSchema.required.includes(name)) {
          inputSchema.required.push(name)
        }
      }
      if (requestBodySchema.additionalProperties !== undefined) {
        inputSchema.additionalProperties = requestBodySchema.additionalProperties
      }
    } else {
      inputSchema.properties.body = requestBodySchema
      if (requestBodyRequired) {
        inputSchema.required.push('body')
      }
    }
  }

  if (inputSchema.required.length === 0) {
    delete inputSchema.required
  }

  return inputSchema
}
