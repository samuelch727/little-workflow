import { isBuiltin } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import {
  workerdBuildOptions,
  workerdBuiltins,
  workerdJustBash,
  workerdStubs,
} from "../../littledb-client/src/agents/bundle/plugins.ts";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const harnessGitCache = fileURLToPath(new URL("../../little-harness/dist/skills/git-cache.js", import.meta.url));
const unsupportedHostFeatures = {
  name: "workflow-host-features",
  setup(builder) {
    builder.onResolve({ filter: /\/git-cache\.js$/ }, (args) => {
      if (fileURLToPath(new URL(args.path, pathToFileURL(args.importer))) === harnessGitCache) {
        return { path: "git", namespace: "workflow-host-features" };
      }
    });
    builder.onResolve({ filter: /^@ai-sdk\/mcp\/mcp-stdio$/ }, () => ({
      path: "stdio", namespace: "workflow-host-features",
    }));
    builder.onLoad({ filter: /^git$/, namespace: "workflow-host-features" }, () => ({
      contents: `export function materializeRemoteGitSource() {
        throw new Error("Workerd workflows cannot load skills from Git.");
      }`,
    }));
    builder.onLoad({ filter: /^stdio$/, namespace: "workflow-host-features" }, () => ({
      contents: `export class Experimental_StdioMCPTransport {
        constructor() { throw new Error("Workerd workflows cannot use a stdio MCP transport."); }
      }`,
    }));
  },
};

// Adapt static CommonJS imports to ESM so consumers can bundle this entry a second time.
const commonJsBuiltins = {
  name: "workflow-workerd-builtins",
  setup(builder) {
    builder.onResolve({ filter: /^(?:node:)?[a-z_/]+$/ }, (args) => {
      if (args.kind !== "require-call" || !isBuiltin(args.path)) return undefined;
      return { path: args.path.replace(/^node:/, ""), namespace: "workflow-workerd-builtins" };
    });
    builder.onLoad({ filter: /.*/, namespace: "workflow-workerd-builtins" }, ({ path }) => ({
      contents: `export { default } from "node:${path}"; export * from "node:${path}";`,
    }));
  },
};

const { banner, ...options } = workerdBuildOptions();
const result = await build({
  ...options,
  absWorkingDir: cwd,
  entryPoints: ["dist/entries/workerd.js"],
  outfile: "dist/workerd.js",
  legalComments: "linked",
  plugins: [unsupportedHostFeatures, commonJsBuiltins, workerdBuiltins(), workerdStubs(), workerdJustBash()],
  metafile: true,
});

const nodeOnly = /(?:better-sqlite3|event-storage-sqlite|\/jiti\/|\/cross-spawn\/|\/undici\/|\/git-cache\.js|node:child_process)/u;
const bundled = [
  ...Object.keys(result.metafile.inputs),
  ...Object.values(result.metafile.outputs).flatMap(output => output.imports.map(entry => entry.path)),
];
const unsupported = bundled.filter(path => nodeOnly.test(path));
if (unsupported.length > 0) throw new Error(`Workerd bundle contains Node-only modules: ${unsupported.join(", ")}`);
