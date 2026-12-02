import { NAME_PATTERN } from "../agents/protocol.js";
import { checkFolderPaths, readKnowledgeOriginals, readSourceFiles } from "../agents/source.js";
import { inlinePullFile, readPullFile } from "./agent-folder.js";
import { agentPullConnection, CliError, type AgentPullSignIn, type ServiceConfig as Config } from "./auth.js";
import { configuredApi, configuredFetch } from "./service-api.js";

export { NAME_PATTERN as AGENT_NAME_PATTERN };

async function downloadPullFile(connection: Config, path: string, bytes: number): Promise<Uint8Array> {
  const response = await configuredFetch(connection, "GET", path, undefined, {}, "error");
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new CliError(`A pull file is unavailable (${response.status}).`);
  }
  const reader = response.body.getReader();
  const data = new Uint8Array(bytes);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return data.subarray(0, length);
      if (length + value.length > bytes) throw new CliError("A downloaded file is larger than its deployment entry.");
      data.set(value, length);
      length += value.length;
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
}

export async function readAgentPull(connection: Config, agent: string, legacy = false) {
  if (!NAME_PATTERN.test(agent)) throw new CliError("Invalid agent name.");
  const agentPath = `/agents/${encodeURIComponent(agent)}`;
  const snapshot = await configuredApi<{
    deployment: string; managed: boolean; source: unknown;
    content?: { version: string; instructions: string | null; knowledge: unknown } | null;
  }>(connection, "GET", `${agentPath}/pull`, undefined, undefined, legacy);
  if (!/^dep_[A-Za-z0-9_-]+$/.test(snapshot.deployment) || typeof snapshot.managed !== "boolean")
    throw new CliError("LittleDB returned an invalid production deployment.");
  const deploymentPath = `${agentPath}/deployments/${snapshot.deployment}`;
  const source = snapshot.source === null ? [] : readSourceFiles(snapshot.source, "pull");
  const files = source.map((file) => ({
    ...file,
    load: () => downloadPullFile(connection, `${deploymentPath}/source/${file.sha256}`, file.bytes),
  }));
  if (snapshot.content != null) {
    const { version, instructions, knowledge } = snapshot.content;
    if (!snapshot.managed || typeof version !== "string" || !/^ver_[A-Za-z0-9_-]{1,128}$/.test(version) ||
        instructions !== null && typeof instructions !== "string") {
      throw new CliError("LittleDB returned an invalid production content version.");
    }
    if (instructions !== null) {
      const index = files.findIndex((file) => file.path === "instructions.md");
      const file = inlinePullFile("instructions.md", instructions);
      if (index === -1) files.push(file);
      else files[index] = file;
    }
    for (const file of readKnowledgeOriginals(knowledge)) {
      const path = `knowledge/${file.path}`;
      if (file.kind === "inline") {
        const inline = inlinePullFile(path, file.text);
        if (inline.bytes !== file.bytes || inline.sha256 !== file.sha256)
          throw new CliError("Inline knowledge did not match its production version.");
        files.push(inline);
        continue;
      }
      files.push({
        path, bytes: file.bytes, sha256: file.sha256,
        load: () => downloadPullFile(connection, `${deploymentPath}/pull/${version}/knowledge/${file.sha256}`, file.bytes),
      });
    }
  }
  if (files.length === 0) throw new CliError("The production deployment has no retained source or instructions.");
  checkFolderPaths(files.map(({ path }) => path));
  return { deployment: snapshot.deployment, sourceRetained: snapshot.source !== null, files };
}

/** Read and verify the files a scaffolder can wrap, without writing the project. */
export async function pullStandardAgent(agent: string, signIn: AgentPullSignIn): Promise<ReadonlyMap<string, Uint8Array>> {
  if (!NAME_PATTERN.test(agent)) throw new CliError("Invalid agent name.");
  const connection = await agentPullConnection(signIn);
  const detail = await configuredApi<{
    agent?: { builtIn?: string; production?: { id?: string } };
  }>(connection, "GET", `/agents/${encodeURIComponent(agent)}`);
  const production = detail.agent?.production?.id;
  if (detail.agent?.builtIn !== "standard" || typeof production !== "string") {
    throw new CliError(`Only agents made in the LittleDB web app with their standard production deployment can be wrapped. Run littledb pull ${agent} to work in the agent's own project.`);
  }
  const snapshot = await readAgentPull(connection, agent);
  if (snapshot.deployment !== production) {
    throw new CliError(`Production changed while reading ${agent}. Run the create command again.`);
  }
  const files = new Map<string, Uint8Array>();
  for (const file of snapshot.files) {
    if (file.path === "agent.ts" || file.path === "instructions.md" || file.path.startsWith("knowledge/"))
      files.set(file.path, await readPullFile(file));
  }
  if (!files.has("agent.ts") || !files.has("instructions.md")) {
    throw new CliError("The standard production deployment is missing agent.ts or instructions.md.");
  }
  return files;
}
