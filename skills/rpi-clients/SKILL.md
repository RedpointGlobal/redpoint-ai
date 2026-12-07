---
name: rpi-clients
title: RPI Clients (Tenants)
description: ADMIN-ONLY cluster directory — NOT for "my clients". Lists or looks up EVERY Client (tenant) provisioned on the cluster, by ID or name; requires cluster-admin rights. Use ONLY for explicit all-tenants / cluster-wide phrasing ("all clients", "every tenant", "list all clients on the cluster"). Anything about the CALLER's own clients — "my clients", "my RPI clients", "list my clients", "my tenants", "which clients can I access?" — is rpi-admin (user-scoped), never this skill.
type: action
mcpToolFilter:
  - list_clients
  - get_client_by_id
  - get_client_by_name
maxSteps: 5
tags: [rpi, clients, tenants]
---

# RPI Clients (Tenants)

Tools for inspecting the **Clients** provisioned on this RPI cluster. In RPI vocabulary a *Client* is a tenant — a customer-facing workspace that owns its own audiences, interactions, selection rules, folder tree, configuration, and audit history. Every other RPI operation flows through one Client at a time, identified by `X-ClientID`.

## Identity is the UUID, presentation is the name

Every downstream RPI tool (rpi-audiences, rpi-interactions, rpi-selection-rules, rpi-folders, rpi-admin) accepts `clientId` as a **UUID**. When you call `list_clients`, `get_client_by_id`, or `get_client_by_name`, the response always contains both `id` (UUID) and `name` (friendly display string). **Always retain the `id` in working memory** so subsequent tool calls in the same conversation can pass it through. Display preference is a separate concern — show `name` to the user for readability — but the UUID is the identity that downstream tools require. **Never pass a Client name where a `clientId` is expected; the call will fail.**

## Tool inventory

- `list_clients` — return all Clients (tenants) provisioned on this RPI cluster. Read-only, no required args.
- `get_client_by_id` — fetch a single Client by its UUID.
- `get_client_by_name` — fetch a single Client by its exact (case-insensitive) display name.

## How a Client maps to other operations

Every audience / interaction / selection-rule / folder / report call carries a `clientId` argument (or implicitly the configured default). That `clientId` IS the Client UUID returned by these tools — but this skill is the cluster-admin directory, not how a request is scoped to a tenant:

- User wants to work with audiences in tenant "Acme" → **not this skill.** The conversation's active tenant already applies to every call, and the router switches tenants with `set_active_tenant`. If that is what the parent passed, say so and return without calling a tool.
- User asks for every tenant on the cluster ("list all clients", "every tenant") → `list_clients` and present the names. UUIDs are not displayed unless the user asks, but they remain in your working memory for any follow-up.

## Common workflows

### "List all clients on the cluster" / "every tenant"

This skill never answers "my clients" / "my RPI clients" / "which clients can I access?" — those are the CALLER's tenants, answered by rpi-admin. If that is what the parent passed, say so and return without calling `list_clients`.

1. `list_clients` with no args.
2. **Always include the `id` (UUID) alongside the `name` in your response.** The parent agent uses this UUID as `clientId` for every downstream skill call (rpi-audiences, rpi-interactions, etc.); once your sub-agent returns, the parent cannot recover the UUID later. Format as `Name (id: <uuid>)` or list `id` as a separate field — either is fine — but do not omit it. Optional secondary fields: `description`, `isActive`, `createdAt`. **Never substitute the name for the UUID** when handing off.
3. If the list is long, group or sort by name.

### "Find the Acme tenant" / "what's the ID of client X?"

1. `get_client_by_name` with the user-stated name.
2. **Always include the returned `id` (UUID) in your response** alongside the `name` and optional `description`. The parent agent passes this UUID as `clientId` to subsequent skill calls; once your sub-agent returns, the parent cannot recover it. Format as `Name (id: <uuid>)` or list `id` as a separate field. Same rule whether or not the user explicitly asked for the UUID.
3. If not found, fall back to `list_clients` and offer near-name matches.

### "In tenant Acme, …" (scoping another request)

Not this skill. A request scoped to a tenant runs in the conversation's active tenant, or after the router switches with `set_active_tenant` (which checks the caller's own tenants). Say so and return without calling a tool. `get_client_by_name` is the cluster-admin directory lookup: use it only when the user explicitly asks to look a client up in the cluster directory.

### When no Client is named

The server applies the conversation's active tenant (the one the caller selected, else `RPI_DEFAULT_CLIENT_ID`) to every call. If the parent's request does not name a specific Client ("what's my tenant", "which clients can I access"), that is rpi-admin's (the caller's own tenants) — say so and return. Call `list_clients` only for explicit all-tenants / cluster-wide requests.

### Not permitted (HTTP 403)

`list_clients` needs cluster-admin rights. When it is refused, say plainly that **your RPI account** doesn't have cluster-admin rights to list every tenant, and suggest asking "which clients can I access?" for the tenants the account can reach. Don't attribute it to a service account.

## Display guidance recap

- **Always emit the UUID in your response back to the parent agent.** This skill is invoked via sub-agent dispatch (`execute_skill`); your response is the only thing the parent sees, so anything you don't render is lost forever. The parent decides downstream presentation — your job is to surface the identity (`id`) plus the friendly label (`name`), every time.
- Show `isActive: false` distinctly — these are tenants but inactive ones generally shouldn't be operated on.
- For the all-clients output, sort by name; the cluster is rarely large enough to need pagination at this layer.
