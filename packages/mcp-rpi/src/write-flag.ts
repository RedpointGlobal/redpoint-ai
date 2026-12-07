/** Whether this deployment offers the authoring writes: RPI_WRITE_TOOLS_ENABLED is exactly "true" (server.ts). */
export const writeToolsEnabled = (env: Record<string, string | undefined> = process.env): boolean =>
  env.RPI_WRITE_TOOLS_ENABLED === "true";
