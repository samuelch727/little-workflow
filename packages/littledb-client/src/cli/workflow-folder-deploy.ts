import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import * as esbuild from "esbuild";
import { sharedModules, workerdBuildOptions, workerdBuiltins, workerdStubs, workerdWorkflowStorage } from "../agents/bundle/plugins.js";
import { AGENT_ENTRY_FILES } from "../agents/bundle/index.js";
import { assertNoCheckInputs } from "../agents/bundle/compiler.js";
import { CliError } from "./auth.js";

export function workflowFolderEntry(folder: string) {
  const entries = ["workflow.ts", "workflow.mts", "workflow.js", "workflow.mjs"]
    .map(file => join(folder, file)).filter(file => existsSync(file));
  if (entries.length > 1 || (entries.length && AGENT_ENTRY_FILES.some(file => existsSync(join(folder, file))))) {
    throw new CliError("A deployment folder needs a single workflow or agent entry.");
  }
  return entries[0];
}

export async function bundleWorkflowFolder(folder: string, file: string) {
  if (["tools", "skills"].some(directory => existsSync(join(folder, directory)))) {
    throw new CliError("Hosted workflow folder tools and skills are unavailable.");
  }
  // The generated module reads the definition inside the service's isolated inspector.
  // This build does not import the workflow in the CLI process.
  const entry = `
    import workflow, * as authoring from ${JSON.stringify(file)};
    import { declaredShapes } from "@little-stack/littledb";
    function modelId(value) {
      const model = value?.aiSdkModel ?? value;
      if (typeof model !== "string" || !model) throw new Error("Declare a named model.");
      return model;
    }
    if (!workflow || typeof workflow.run !== "function" || workflow.globalTools?.length ||
        workflow.agents?.length || workflow.bash || workflow.memory || workflow.worker ||
        workflow.planner?.harness || workflow.planner?.skills?.length || workflow.planner?.tools) {
      throw new Error("The workflow definition uses an unavailable capability.");
    }
    const { workflow: shapes } = await declaredShapes(workflow);
    const main = modelId(workflow.models?.[0]);
    const planner = modelId(workflow.planner?.model);
    const options = authoring.hosted ?? {};
    export default {
      slug: workflow.id,
      content: {
        goal: workflow.description ?? workflow.id,
        instructions: workflow.policy,
        input: shapes.input ?? {},
        output: shapes.output,
        models: { default: main, ...(planner === main ? {} : { planner }) },
        tools: [],
        limits: options.limits ?? { maxUsd: 0.5, maxSteps: 50 },
      },
      planningInput: options.planningInput,
    };
  `;
  const result = await esbuild.build({
    ...workerdBuildOptions(),
    absWorkingDir: realpathSync(folder),
    stdin: { contents: entry, resolveDir: folder, loader: "js", sourcefile: "workflow-folder.js" },
    write: false, metafile: true, minify: true, keepNames: true,
    plugins: [sharedModules(), workerdBuiltins(), workerdStubs(), workerdWorkflowStorage(), {
      name: "workflow-folder-shell",
      setup(build) {
        build.onResolve({ filter: /^just-bash$/ }, () => ({ path: "./lib-shell.js", external: true }));
      },
    }],
  });
  assertNoCheckInputs(realpathSync(folder), Object.keys(result.metafile.inputs));
  const bundle = result.outputFiles[0]!.text;
  if (Buffer.byteLength(bundle) > 4 * 1024 * 1024) throw new CliError("The workflow bundle exceeds 4 MiB.");
  return bundle;
}

/** The graph link stays on the configured cell and points to the admitted version. */
export function workflowBranchGraphUrl(origin: string, path: unknown, slug: string, branch: string, versionId: string) {
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") ||
      path.includes("\\") || /[\x00-\x20\x7f]/.test(path) || !/^ver_[a-z0-9]+$/.test(versionId)) return;
  const url = new URL(path, origin);
  const expected = `/workflows/${encodeURIComponent(slug)}/branches/${encodeURIComponent(branch)}`;
  const prefix = url.pathname.slice(0, -expected.length);
  if (url.origin !== origin || !url.pathname.endsWith(expected) || url.hash ||
      (prefix !== "" && !/^\/[a-z0-9-]{1,63}\/[a-z0-9-]{1,63}$/.test(prefix)) ||
      url.searchParams.getAll("versionId").length !== 1 || url.searchParams.get("versionId") !== versionId ||
      [...url.searchParams.keys()].some(key => key !== "versionId" && key !== "project") ||
      (url.searchParams.has("project") && (prefix !== "" || url.searchParams.getAll("project").length !== 1 ||
        !/^prj_[a-z0-9]+$/.test(url.searchParams.get("project") ?? "")))) return;
  return url.href;
}
