import type { FlexFilesClient } from "./api/client.js";
import type { ToolInfo } from "./api/types.js";
import { FALLBACK_TOOLS } from "./catalogFallback.js";

// The tool list decides the action enum the assistant sees, so it's read
// once at startup. A slow or older API (no /tools yet) must not hold the
// server up: after this long the bundled copy is used.
const CATALOG_TIMEOUT_MS = 4_000;

export interface Catalog {
  tools: ToolInfo[];
  source: "api" | "bundled";
  get(action: string): ToolInfo | undefined;
}

function isToolList(value: unknown): value is ToolInfo[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (tool) =>
        typeof tool?.action === "string" &&
        Array.isArray(tool?.accepts) &&
        Array.isArray(tool?.settings) &&
        Number.isInteger(tool?.minFiles) &&
        Number.isInteger(tool?.maxFiles),
    )
  );
}

export function makeCatalog(tools: ToolInfo[], source: Catalog["source"]): Catalog {
  const byAction = new Map(tools.map((tool) => [tool.action, tool]));
  return { tools, source, get: (action) => byAction.get(action) };
}

export async function loadCatalog(client: FlexFilesClient): Promise<Catalog> {
  try {
    const tools = await client.listTools(undefined, CATALOG_TIMEOUT_MS);
    if (isToolList(tools)) return makeCatalog(tools, "api");
  } catch {
    // Offline or an API without /tools: fall through to the bundled list.
  }
  return makeCatalog(FALLBACK_TOOLS, "bundled");
}

/** One line per tool, for the convert_file description. */
export function actionSummaryLines(catalog: Catalog): string {
  return catalog.tools.map((tool) => `- ${tool.action}: ${tool.summary}`).join("\n");
}
