import { toolFiles } from "./folder-layout.js";
import type { Tool, ToolSet } from "ai";
import { withMock, type ToolMock } from "../tool-effects.js";
import { importDefault, importDefaultModule } from "./module-loader.js";

/**
 * Discover an agent folder's tools from `<agentDir>/tools/*.{ts,js,...}`. Each file default-exports
 * an AI SDK tool; the tool name is the filename without extension. `*.test.*`/`*.spec.*` files are
 * skipped. A sibling `<name>.mock.*` supplies the tool's stand-in. Returns `{}` without a tools directory.
 */
export async function discoverTools(agentDir: string): Promise<ToolSet> {
  const tools: ToolSet = {};
  for (const { name, file, mock } of await toolFiles(agentDir)) {
    const tool = await importDefault<Tool<any, any>>(file);
    if (mock === undefined) {
      tools[name] = tool;
      continue;
    }
    const { default: standIn } = await importDefaultModule<ToolMock>(mock).catch((error: unknown) => {
      throw new Error(`Could not load tool mock ${mock}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    });
    if (typeof standIn !== "function") throw new Error(`${mock} must default-export a function.`);
    tools[name] = withMock(tool, standIn);
  }
  return tools;
}
