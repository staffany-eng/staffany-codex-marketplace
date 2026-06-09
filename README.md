# StaffAny Codex Marketplace

This repository exposes the StaffAny Workspace API plugin as a Codex plugin marketplace.

## Install

Run this once in a terminal:

```bash
codex plugin marketplace add staffany-eng/staffany-codex-marketplace --ref main
```

Then restart Codex and open **Plugins**. Select **StaffAny Codex Plugins**, install **StaffAny**, and start a new thread with:

```text
Use StaffAny to verify my current organisation.
```

## StaffAny API key setup

The plugin uses each user's own StaffAny Workspace API key. Do not share keys in chat.

When Codex asks to set up StaffAny:

1. Open StaffAny Workspace API Keys:
   <https://app.staffany.com/settings/others/workspace-api-keys>
2. Generate a Workspace API key for the organisation you want Codex to query.
3. Paste the key into the local setup wizard opened by Codex.
4. Ask Codex to verify the current organisation before requesting payroll, timesheets, shifts, staff, or sales reports.

Workspace API keys are visible to Owner and Manager users only when Workspace API keys are enabled for the organisation.

## What the plugin can do

The plugin is read-only. It exposes StaffAny Workspace API tools for current user/org context, groups, sections, roles, staff, timesheets, shifts, payroll, compensation, day-offs, and sales.

The plugin does not create, update, assign, or delete shifts or day-offs.
