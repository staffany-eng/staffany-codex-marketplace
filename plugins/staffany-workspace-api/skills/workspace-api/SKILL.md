---
name: workspace-api
description: Use StaffAny Workspace API MCP tools to answer org-scoped StaffAny questions with read-only live data.
---

# StaffAny Workspace API

Use this skill when the user asks Codex to inspect, summarize, or report on
StaffAny Workspace API data through the bundled MCP tools.

## Required checks

- Treat `/workspace/v1/*` as beta.
- If StaffAny is not connected, call `staffany_connection_status` and then
  `staffany_start_setup`.
- After setup succeeds, tell the user to call `workspace_get_me` in the same
  thread to verify the current organisation.
- Never ask the user to paste a Workspace API key into Codex chat. The key must
  be pasted into the local setup wizard only.
- The setup wizard links to
  `https://app.staffany.com/settings/others/workspace-api-keys`.
- If that page is unavailable, explain that Workspace API Keys are visible to
  Owner and Manager users only when `workspaceApiKeysEnabled` is enabled.
- Always call `workspace_get_me` before answering org-scoped questions.
- State the organisation name/id returned by `workspace_get_me` when the answer
  could depend on org context.
- Workspace API tokens are opaque bearer tokens prefixed with `wks_`.
- A token maps to one organisation. Do not ask the user for an organisation id
  header; the API derives org context from the token.
- Keep the token out of responses, logs, and generated artifacts.

## Read-only boundary

The bundled MCP server intentionally exposes only read/reporting tools:

- current user and organisation
- own org memberships, current org, groups, sections, roles, and staff
- published timesheets, shifts, payroll, compensation, day-offs, and sales

Do not claim the plugin can create, assign, update, or delete shifts/day-offs.
Those write endpoints are excluded in v1.

The MCP server bundles read tool schemas generated from `/docs/openapi.json`,
filtered by the plugin's hardcoded allowlist. Live data changes are visible
immediately through API calls, but API shape/tool descriptor changes require a
refreshed plugin release and a new Codex thread. Newly exposed endpoints require
a reviewed plugin release.

## Reporting guidance

- Prefer concise answers with the main number first.
- If the user gives a relative month like "May", state the assumed year.
- For payroll questions, use `workspace_get_payroll` with `payrunSelector`.
- For timesheets, include the required date range and any schema-required
  fields from the tool definition, including `clockAttempts` when present.
- For any permission or auth failure, report the Workspace API status/code and
  request id when returned by the API.
