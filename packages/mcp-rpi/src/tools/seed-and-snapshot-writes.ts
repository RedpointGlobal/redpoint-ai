/**
 * Write tools added with the RPI 7.9 API: update a seed definition's attribute, update a
 * seed group, run an audience snapshot now.
 *
 * Like every tool that declares `readOnlyHint: false`, these are registered in full
 * (schema, handler, description) and DISABLED at boot by the write-tool sweep
 * (server.ts disableWriteTools): absent from tools/list, refused on tools/call. They
 * are accounted for, not missing — enabling one is its name in WRITE_TOOLS_ALLOWED and
 * a rebuild. Request bodies follow the 7.9 request messages
 * (SeedDefinitionUpdateAttributeJsonRequestMessage,
 * SeedDefinitionUpdateSeedGroupJsonRequestMessage); the snapshot run takes only its id.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { RPIApiClient } from "../client/rpi-api.js";
import type { components } from "../client/rpi-types.js";
import { createToolRegistrar } from "../tool-categories.js";
import { clientIdSchema, errorContent, jsonContent, targetUrlOf, verboseSchema } from "./generated-shared.js";

type WorkflowInfo = components["schemas"]["WorkflowInfoJsonResponseMessage"];

const guid = (what: string) => z.string().uuid().describe(what);

/** The write annotations: a write, not destructive, not idempotent, closed world. */
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

export function registerSeedAndSnapshotWriteTools(server: McpServer, rpiClient: RPIApiClient) {
  const configuration = createToolRegistrar(server, "configuration");
  const operations = createToolRegistrar(server, "operations");

  configuration(
    "update_seed_definition_attribute",
    {
      _meta: { endpoints: ["/client/configuration/seed-definition/update-attribute"] },
      title: "Update Seed Definition Attribute",
      description:
        "WRITE. Update one attribute of a seed definition (PATCH /client/configuration/seed-definition/update-attribute): its name, description, default value or position. Omitted fields stay as they are; an empty description clears it. Disabled on the read-only server.",
      inputSchema: {
        seedDefinitionId: guid("The seed definition's ID"),
        seedAttributeId: guid("The ID of the seed attribute to update"),
        name: z.string().optional().describe("New name (omit or empty to keep the current name)"),
        description: z.string().optional().describe("New description (omit to keep; empty string clears it)"),
        defaultValue: z.string().optional().describe("New default value, converted to the attribute's data type (omit to keep)"),
        order: z.number().int().min(1).optional().describe("New position, starting at 1 (omit to keep)"),
        clientId: clientIdSchema,
        verbose: verboseSchema,
      },
      annotations: WRITE,
    },
    async ({ seedDefinitionId, seedAttributeId, name, description, defaultValue, order, clientId, verbose }, extra) => {
      try {
        const body: Record<string, unknown> = { id: seedDefinitionId, seedAttributeID: seedAttributeId };
        if (name !== undefined) body.name = name;
        if (description !== undefined) body.description = description;
        if (defaultValue !== undefined) body.defaultValue = defaultValue;
        if (order !== undefined) body.order = order;
        const result = await rpiClient.patch(extra.authInfo?.token, "/client/configuration/seed-definition/update-attribute", body, {
          clientId,
          verbose,
          baseUrl: targetUrlOf(extra),
        });
        return jsonContent(result);
      } catch (error) {
        return errorContent("Error updating the seed definition attribute", error);
      }
    },
  );

  configuration(
    "update_seed_definition_seed_group",
    {
      _meta: { endpoints: ["/client/configuration/seed-definition/update-seed-group"] },
      title: "Update Seed Definition Seed Group",
      description:
        "WRITE. Update a seed group's name or description in a seed definition (PATCH /client/configuration/seed-definition/update-seed-group). Omitted fields stay as they are; an empty description clears it; a name another seed group already uses (any casing) is refused. Disabled on the read-only server.",
      inputSchema: {
        seedDefinitionId: guid("The seed definition's ID"),
        seedGroupId: guid("The ID of the seed group to update"),
        name: z.string().optional().describe("New name (omit or empty to keep the current name)"),
        description: z.string().max(1000).optional().describe("New description, at most 1000 characters (omit to keep; empty string clears it)"),
        clientId: clientIdSchema,
        verbose: verboseSchema,
      },
      annotations: WRITE,
    },
    async ({ seedDefinitionId, seedGroupId, name, description, clientId, verbose }, extra) => {
      try {
        const body: Record<string, unknown> = { id: seedDefinitionId, seedGroupID: seedGroupId };
        if (name !== undefined) body.name = name;
        if (description !== undefined) body.description = description;
        const result = await rpiClient.patch(extra.authInfo?.token, "/client/configuration/seed-definition/update-seed-group", body, {
          clientId,
          verbose,
          baseUrl: targetUrlOf(extra),
        });
        return jsonContent(result);
      } catch (error) {
        return errorContent("Error updating the seed group", error);
      }
    },
  );

  operations(
    "run_audience_snapshot",
    {
      _meta: { endpoints: ["/client/operations/snapshots/{id}/run"] },
      title: "Run Audience Snapshot",
      description:
        "WRITE. Run an audience snapshot now (POST /client/operations/snapshots/{id}/run), as Run Snapshot Now on the client's Operations > Audience Snapshots tab does. Returns the started workflow's info; follow it with get_audience_snapshot_workflows_status. Disabled on the read-only server.",
      inputSchema: {
        snapshotId: guid("The audience snapshot's ID"),
        clientId: clientIdSchema,
        verbose: verboseSchema,
      },
      annotations: WRITE,
    },
    async ({ snapshotId, clientId, verbose }, extra) => {
      try {
        const result = await rpiClient.post<WorkflowInfo>(
          extra.authInfo?.token,
          `/client/operations/snapshots/${encodeURIComponent(snapshotId)}/run`,
          undefined,
          { clientId, verbose, baseUrl: targetUrlOf(extra) },
        );
        return jsonContent(result);
      } catch (error) {
        return errorContent("Error running the audience snapshot", error);
      }
    },
  );
}
