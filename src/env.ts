import { join } from "node:path";

/**
 * Where a model key is looked for, in the order read. `.env.local` first.
 *
 * Read relative to the project, not to wherever the process started. The MCP
 * server reads these again on every audit, so a key the user adds while their
 * agent is open is picked up on the next call, without a restart.
 */
export const ENV_FILES = [".env.local", ".env"] as const;

export function loadDotEnv(directory = "."): void {
  const load = (process as NodeJS.Process & { loadEnvFile?: (path: string) => void }).loadEnvFile;
  if (typeof load !== "function") return; // Node older than 20.12
  for (const file of ENV_FILES) {
    try {
      load(join(directory, file));
    } catch {
      // No file, or unreadable. Both are normal.
    }
  }
}
