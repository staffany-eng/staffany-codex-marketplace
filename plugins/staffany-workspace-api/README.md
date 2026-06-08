# StaffAny Codex Plugin

Personal Codex plugin for read-only StaffAny access through the Workspace API.

## Setup

For normal use, install the plugin and ask Codex to use StaffAny. If StaffAny
is not connected yet, Codex will expose a local setup wizard.

1. Open the local setup wizard from Codex.
2. Open StaffAny Workspace API Keys:
   <https://app.staffany.com/settings/others/workspace-api-keys>
3. In StaffAny, go to Settings > Account & Security > Workspace API Keys if
   navigating manually.
4. Generate a Workspace API Key for the current organisation.
5. Paste the key into the local setup wizard. Do not paste it into Codex chat.
6. The wizard verifies `/workspace/v1/me` and saves the config at
   `~/.staffany/codex-plugin/config.json`.
7. Return to Codex and call `workspace_get_me` to verify the current
   organisation.

Workspace API Keys are visible to Owner and Manager users only when
`workspaceApiKeysEnabled` is enabled for the organisation.

For internal/dev usage, environment variables override the local config:

```bash
export STAFFANY_WORKSPACE_API_BASE_URL="https://api.staffany.com"
export STAFFANY_WORKSPACE_API_TOKEN="wks_<prefix>.<secret>"
```

The token is a beta Workspace API bearer token. It is single-organisation, so
always verify the active organisation with `workspace_get_me` before answering
org-scoped questions.

## Tools

The MCP server starts even before StaffAny is connected and exposes:

- `staffany_connection_status`
- `staffany_start_setup`
- all reviewed read-only `workspace_*` tools, which are credential-gated at
  call time

Read tool descriptors are bundled from `${baseUrl}/docs/openapi.json` during
plugin development with `npm run refresh-tools`. MCP startup does not fetch
OpenAPI, so first `tools/list` is fast and the same thread can use
`workspace_get_me` immediately after the setup wizard saves a verified key.
Scheduling and day-off write endpoints are intentionally hidden in v1.

Live StaffAny data changes are reflected immediately by tool calls. API
shape/tool descriptor changes require `npm run refresh-tools`, reinstalling the
plugin, and a new Codex thread to pick up the updated plugin release. Newly
exposed endpoints require a reviewed plugin release.

## Local Checks

```bash
npm test
npm run list-tools
npm run check-tools
```

`npm run list-tools` lists setup/status tools and all bundled read-only
Workspace API tools. `npm run check-tools` fetches `/docs/openapi.json` and
fails when the bundled descriptors are stale or an allowlisted endpoint is
missing.
