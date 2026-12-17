import { Bash, InMemoryFs } from "just-bash";
import { createHook } from "node:async_hooks";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { tool } from "ai";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createFsFileWriter } from "../files/fs-file-writer.js";
import { localHost, localSessionWorkspace } from "../local-host/index.js";
import { resolveLocalHostPaths } from "../local-host/paths.js";
import { LocalSessionStore, type LocalHarnessSession } from "../local-host/session-store.js";
import { virtualHost } from "../virtual-host/virtual-host.js";
import { withTempDir } from "../test/temp.js";
import { resolveTraceOptions } from "../trace/options.js";
import { createShellRuntime } from "./shell-runtime.js";
import {
  bashOptionsForRuntime,
  buildWorkspaceFs,
  execBashSafely,
  justBashSandbox,
  defenseInDepthForAdapter,
} from "./just-bash-runtime.js";

describe("justBashSandbox()", () => {
  function cappedWorkspace() {
    const filesystem = new InMemoryFs();
    return {
      workspace: { sessionId: "cap", workingDir: "/", mounts: [], filesystem },
      files: createFsFileWriter(filesystem),
      runtime: { codeRuns: { capMs: 100 } },
    };
  }

  it("reports the original host cap when the adapter timer wins", async () => {
    const runtime = await justBashSandbox()(cappedWorkspace());
    vi.useFakeTimers();
    // The remaining budget shrinks between clock reads, but the host timer stays at 100 ms.
    let now = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now++);
    try {
      const result = runtime.shellTool().execute!({ command: "sleep 1" }, {} as never);
      await vi.advanceTimersByTimeAsync(99);
      await expect(result).resolves.toEqual({ stdout: "", stderr: "Command reached the host cap of 100 ms.", exitCode: 124 });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      clock.mockRestore();
      vi.useRealTimers();
    }
  });

  it("retains a shorter timeout chosen by the adapter caller", async () => {
    const bash = new Bash({ defenseInDepth: false });
    const runtime = createShellRuntime({
      ...cappedWorkspace(),
      execute: (input, context) => execBashSafely(bash, { ...input, cwd: "/", env: {}, timeoutMs: 25 }, context.abortSignal),
    });
    vi.useFakeTimers();
    try {
      const result = runtime.shellTool().execute!({ command: "sleep 1" }, {} as never);
      await vi.advanceTimersByTimeAsync(25);
      await expect(result).resolves.toEqual({ stdout: "", stderr: "Command timed out after 25ms", exitCode: 124 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves a command's own exit 124 and timeout-like output", async () => {
    const runtime = await justBashSandbox()(cappedWorkspace());
    const command = "echo kept; printf 'Command timed out after 99ms' >&2; exit 124";
    await expect(runtime.shellTool().execute!({ command }, {} as never))
      .resolves.toEqual({ stdout: "kept\n", stderr: "Command timed out after 99ms", exitCode: 124 });
  });

  it("runs shell commands against /session and /artifacts", async () => {
    await withTempDir(async (dir) => {
      const session = await new LocalSessionStore(resolveLocalHostPaths({ dataDir: dir }, dir)).getOrCreate({
        id: "chat",
      });
      await session.files.writeText("/session/input.txt", "hello");

      const runtime = await justBashSandbox()({ workspace: localSessionWorkspace(session), files: session.files });
      const shell = runtime.shellTool();
      const result = await (shell as any).execute(
        { command: "cat /session/input.txt > /artifacts/out.txt" },
        {},
      );

      expect(result.exitCode).toBe(0);
      expect((await session.files.read("/artifacts/out.txt")).text()).toBe("hello");
    });
  });

  it("reports itself as Tier 0 with the time its commands took", async () => {
    await withTempDir(async (dir) => {
      const session = await new LocalSessionStore(resolveLocalHostPaths({ dataDir: dir }, dir)).getOrCreate({
        id: "chat",
      });

      const runtime = await justBashSandbox()({ workspace: localSessionWorkspace(session), files: session.files });
      expect(runtime.usage?.()).toEqual({ provider: "just-bash", activeMs: 0 });
      const shell = runtime.shellTool();
      await (shell as any).execute({ command: "echo hi" }, {});
      await (shell as any).execute({ command: "echo again" }, {});

      expect(runtime.tiering?.()).toEqual({ tier: "tier-0", commands: { tier0: 2, nextTier: 0, denied: 0 }, escalations: 0 });
      expect(runtime.usage?.()?.activeMs).toBeGreaterThanOrEqual(0);
    });
  });

  it("rejects shell writes outside managed harness roots", async () => {
    await withTempDir(async (dir) => {
      const session = await new LocalSessionStore(resolveLocalHostPaths({ dataDir: dir }, dir)).getOrCreate({
        id: "chat",
      });

      const runtime = await justBashSandbox()({ workspace: localSessionWorkspace(session), files: session.files });
      const shell = runtime.shellTool();
      const result = await (shell as any).execute({ command: "echo nope > /etc/out.txt" }, {});

      expect(result.exitCode).not.toBe(0);
      await expect(session.files.read("/session/../tmp/out.txt")).rejects.toThrow();
    });
  });

  it("rejects shell writes to read-only Persistent Dirs immediately", async () => {
    await withTempDir(async (dir) => {
      const session = (await new LocalSessionStore(
        resolveLocalHostPaths({ dataDir: dir }, dir),
      ).getOrCreate({ id: "chat" })) as LocalHarnessSession;
      await session.files.writeText("/persistent/knowledge/source.txt", "source");
      await session.files.writeText("/persistent/work/.keep", "");
      session.setReadOnlyPersistentDirs(["/persistent/knowledge/"]);

      const runtime = await justBashSandbox()({ workspace: localSessionWorkspace(session), files: session.files });
      const shell = runtime.shellTool();
      const read = await (shell as any).execute({ command: "cat /persistent/knowledge/source.txt" }, {});
      const write = await (shell as any).execute(
        { command: "echo changed > /persistent/knowledge/source.txt" },
        {},
      );
      const linkBypass = await (shell as any).execute(
        { command: "ln /persistent/knowledge/source.txt /persistent/work/source-link.txt" },
        {},
      );

      expect(read).toMatchObject({ exitCode: 0, stdout: "source" });
      expect(write.exitCode).not.toBe(0);
      expect(linkBypass.exitCode).not.toBe(0);
      expect((await session.files.read("/persistent/knowledge/source.txt")).text()).toBe("source");
    });
  });

  it("stores large runtime file diffs under trace artifacts", async () => {
    await withTempDir(async (dir) => {
      const session = (await new LocalSessionStore(
        resolveLocalHostPaths({ dataDir: dir }, dir),
      ).getOrCreate({ id: "chat" })) as LocalHarnessSession;
      await session.files.writeText("/session/large-diff.md", "before\n");
      const events: any[] = [];

      const runtime = await justBashSandbox()({
        workspace: localSessionWorkspace(session),
        files: session.files,
        traceOptions: resolveTraceOptions(
          { fileDiffs: { maxInlineBytes: 24, maxBytesToDiff: 4096 } },
          undefined,
        ),
        emit: async (event) => {
          events.push(event);
        },
      });
      const shell = runtime.shellTool();

      await (shell as any).execute({
        command: "python -c \"open('/session/large-diff.md','w').write('after line\\\\n'*40)\"",
      }, {});

      const diff = events.find(
        (event) => event.type === "harness.file.updated" && event.metadata?.path === "/session/large-diff.md",
      )?.metadata?.diff as { contentRef?: string; truncated?: boolean; preview?: string };
      expect(diff).toMatchObject({
        contentRef: expect.stringMatching(/^\/\.little-harness\/trace\/file-diffs\//u),
        truncated: true,
      });
      expect(diff.preview?.length).toBeLessThanOrEqual(24);
      expect((await session.traceContent!.read(diff.contentRef!)).text()).toContain("+after line");
    });
  });

  it("does not mount /skills for runtime commands", async () => {
    await withTempDir(async (dir) => {
      const session = await new LocalSessionStore(resolveLocalHostPaths({ dataDir: dir }, dir)).getOrCreate({
        id: "chat",
      });

      const runtime = await justBashSandbox()({ workspace: localSessionWorkspace(session), files: session.files });
      const shell = runtime.shellTool();
      const result = await (shell as any).execute({ command: "cat /skills/new.txt" }, {});

      expect(result.exitCode).not.toBe(0);
    });
  });

  it("mounts /.agents read-only for remote skill commands", async () => {
    await withTempDir(async (dir) => {
      const session = await new LocalSessionStore(resolveLocalHostPaths({ dataDir: dir }, dir)).getOrCreate({
        id: "chat",
      });
      const skillDir = path.join(session.paths.root, ".agents", "skills", "remote");
      await mkdir(skillDir, { recursive: true });
      await writeFile(path.join(skillDir, "SKILL.md"), "remote skill", "utf8");

      const runtime = await justBashSandbox()({ workspace: localSessionWorkspace(session), files: session.files });
      const shell = runtime.shellTool();
      const read = await (shell as any).execute({ command: "cat /.agents/skills/remote/SKILL.md" }, {});
      const write = await (shell as any).execute(
        { command: "echo no > /.agents/skills/remote/new.txt" },
        {},
      );

      expect(read).toMatchObject({ exitCode: 0, stdout: "remote skill" });
      expect(write.exitCode).not.toBe(0);
    });
  });

  it("resolves relative .agents skill paths from the default cwd", async () => {
    await withTempDir(async (dir) => {
      const session = await new LocalSessionStore(resolveLocalHostPaths({ dataDir: dir }, dir)).getOrCreate({
        id: "chat",
      });
      const skillDir = path.join(session.paths.root, ".agents", "skills", "remote");
      await mkdir(skillDir, { recursive: true });
      await writeFile(path.join(skillDir, "SKILL.md"), "relative remote skill", "utf8");

      const runtime = await justBashSandbox()({ workspace: localSessionWorkspace(session), files: session.files });
      const shell = runtime.shellTool();
      const read = await (shell as any).execute({
        command: "cat .agents/skills/remote/SKILL.md && echo working > note.txt",
      }, {});

      expect(read).toMatchObject({ exitCode: 0, stdout: "relative remote skill" });
      expect((await session.files.read("/session/note.txt")).text()).toBe("working\n");
    });
  });

  it("hardens the subprocess adapter and only the subprocess adapter", async () => {
    expect(defenseInDepthForAdapter("subprocess")).toBe(true);
    // Not an oversight: the layer patches process-wide globals, so the in-process adapter
    // opts out of a just-bash default that would otherwise reach the embedding host.
    expect(defenseInDepthForAdapter("in-process")).toBe(false);

    await withTempDir(async (dir) => {
      const session = await new LocalSessionStore(
        resolveLocalHostPaths({ dataDir: dir }, dir),
      ).getOrCreate({ id: "adapter-options" });
      const fs = await buildWorkspaceFs(localSessionWorkspace(session), []);
      const optionsFor = (adapter: "in-process" | "subprocess") =>
        bashOptionsForRuntime(fs, "/session", undefined, {
          javascript: true,
          defenseInDepth: defenseInDepthForAdapter(adapter),
        });

      expect(optionsFor("subprocess").defenseInDepth).toBe(true);
      expect(optionsFor("in-process").defenseInDepth).toBe(false);
    });
  });

  it("does not let defense-in-depth patches block host async hooks", async () => {
    await withTempDir(async (dir) => {
      const host = localHost({ dataDir: dir });
      const session = await host.sessions.getOrCreate({ id: "async-hook" });
      const prepared = await host.prepareTurn({
        session,
        turnId: "turn_1",
        persistentDirs: [],
      });
      const runtime = await prepared.createSandbox({});
      const shell = runtime.shellTool() as any;
      const hook = createHook({
        init() {
          void globalThis.performance.now();
        },
      });

      hook.enable();
      try {
        const result = await shell.execute({ command: "echo ok" }, {});
        expect(result).toMatchObject({ stdout: "ok\n", exitCode: 0 });
      } finally {
        hook.disable();
      }
    });
  });

  it("is wired through Local Host prepared turns", async () => {
    await withTempDir(async (dir) => {
      const host = localHost({ dataDir: dir });
      const session = await host.sessions.getOrCreate({ id: "chat" });
      await session.files.writeText("/session/input.txt", "ok");
      const prepared = await host.prepareTurn({
        session,
        turnId: "turn_1",
        persistentDirs: [],
      });

      const runtime = await prepared.createSandbox({});
      const result = await (runtime.shellTool() as any).execute({ command: "cat /session/input.txt" }, {});

      expect(result).toMatchObject({ exitCode: 0, stdout: "ok" });
    });
  });

  it("preserves cwd and environment between shell calls", async () => {
    await withTempDir(async (dir) => {
      const host = localHost({ dataDir: dir });
      const session = await host.sessions.getOrCreate({ id: "shell-state" });
      const prepared = await host.prepareTurn({
        session,
        turnId: "turn_1",
        persistentDirs: [],
      });
      const runtime = await prepared.createSandbox({});
      const shell = runtime.shellTool() as any;

      const setup = await shell.execute(
        { command: "mkdir -p /session/state && cd /session/state && export ANSWER=42" },
        {},
      );
      const followUp = await shell.execute({ command: "pwd && printf $ANSWER" }, {});

      expect(setup).toMatchObject({ exitCode: 0 });
      expect(followUp).toMatchObject({ stdout: "/session/state\n42", exitCode: 0 });
    });
  });

  it("mounts caller-provided runtime mounts", async () => {
    await withTempDir(async (dir) => {
      const external = path.join(dir, "external");
      await mkdir(external, { recursive: true });
      await writeFile(path.join(external, "note.txt"), "hello", "utf8");

      const host = localHost({ dataDir: path.join(dir, "host") });
      const session = await host.sessions.getOrCreate({ id: "mounts" });
      const prepared = await host.prepareTurn({
        session,
        turnId: "turn_1",
        persistentDirs: [],
      });
      const runtime = await prepared.createSandbox({
        mounts: [{ mountPath: "/mnt/custom/", backingPath: external, mode: "ro" }],
      });

      const result = await (runtime.shellTool() as any).execute(
        { command: "cat /mnt/custom/note.txt" },
        {},
      );

      expect(result).toMatchObject({ stdout: "hello", exitCode: 0 });
    });
  });

  it("expands caller-provided wildcard directory mounts", async () => {
    await withTempDir(async (dir) => {
      const steps = path.join(dir, "steps");
      const enrichScratch = path.join(steps, "enrich", "scratch");
      const reviewScratch = path.join(steps, "review", "scratch");
      await mkdir(enrichScratch, { recursive: true });
      await mkdir(reviewScratch, { recursive: true });
      await writeFile(path.join(enrichScratch, "worker-memory-copy.md"), "memory copy", "utf8");
      await writeFile(path.join(reviewScratch, "notes.md"), "review notes", "utf8");

      const host = localHost({ dataDir: path.join(dir, "host") });
      const session = await host.sessions.getOrCreate({ id: "wildcard-mounts" });
      const prepared = await host.prepareTurn({
        session,
        turnId: "turn_1",
        persistentDirs: [],
      });
      const runtime = await prepared.createSandbox({
        mounts: [{ mountPath: "/mnt/scratch/peer-steps/", backingPath: path.join(steps, "*", "scratch"), mode: "ro" }],
      });
      const shell = runtime.shellTool() as any;

      const read = await shell.execute(
        { command: "cat /mnt/scratch/peer-steps/enrich/worker-memory-copy.md && cat /mnt/scratch/peer-steps/review/notes.md" },
        {},
      );
      const write = await shell.execute(
        { command: "echo no > /mnt/scratch/peer-steps/enrich/worker-memory-copy.md" },
        {},
      );

      expect(read).toMatchObject({ stdout: "memory copyreview notes", exitCode: 0 });
      expect(write.exitCode).not.toBe(0);
      await expect(stat(path.join(steps, "*"))).rejects.toThrow();
    });
  });

  it("mounts single files without exposing sibling host files", async () => {
    await withTempDir(async (dir) => {
      const backingDir = path.join(dir, "skill");
      const backingFile = path.join(backingDir, "SKILL.md");
      await mkdir(backingDir, { recursive: true });
      await writeFile(backingFile, "visible", "utf8");
      await writeFile(path.join(backingDir, "secret.txt"), "hidden", "utf8");

      const host = localHost({ dataDir: path.join(dir, "host") });
      const session = await host.sessions.getOrCreate({ id: "file-mount-ro" });
      const prepared = await host.prepareTurn({
        session,
        turnId: "turn_1",
        persistentDirs: [],
      });
      const runtime = await prepared.createSandbox({
        mounts: [{ mountPath: "/mnt/skills/review/SKILL.md", backingPath: backingFile, mode: "ro" }],
      });
      const shell = runtime.shellTool() as any;

      const visible = await shell.execute({ command: "cat /mnt/skills/review/SKILL.md" }, {});
      const copy = await shell.execute(
        { command: "cp /mnt/skills/review/SKILL.md /session/copied.md && cat /session/copied.md" },
        {},
      );
      const sibling = await shell.execute({ command: "cat /mnt/skills/review/secret.txt" }, {});
      const write = await shell.execute({ command: "echo changed > /mnt/skills/review/SKILL.md" }, {});

      expect(visible).toMatchObject({ stdout: "visible", exitCode: 0 });
      expect(copy).toMatchObject({ stdout: "visible", exitCode: 0 });
      expect(sibling.exitCode).not.toBe(0);
      expect(write.exitCode).not.toBe(0);
      expect(await readFile(backingFile, "utf8")).toBe("visible");
    });
  });

  it("mounts writable single files without exposing sibling host files", async () => {
    await withTempDir(async (dir) => {
      const backingDir = path.join(dir, "config");
      const backingFile = path.join(backingDir, "state.json");
      await mkdir(backingDir, { recursive: true });
      await writeFile(backingFile, "{\"count\":0}", "utf8");
      await writeFile(path.join(backingDir, "secret.txt"), "hidden", "utf8");

      const host = localHost({ dataDir: path.join(dir, "host") });
      const session = await host.sessions.getOrCreate({ id: "file-mount-rw" });
      const prepared = await host.prepareTurn({
        session,
        turnId: "turn_1",
        persistentDirs: [],
      });
      const runtime = await prepared.createSandbox({
        mounts: [{ mountPath: "/mnt/state.json", backingPath: backingFile, mode: "rw" }],
      });
      const shell = runtime.shellTool() as any;

      const write = await shell.execute({ command: "echo '{\"count\":1}' > /mnt/state.json" }, {});
      const read = await shell.execute({ command: "cat /mnt/state.json" }, {});
      const copy = await shell.execute(
        { command: "echo '{\"count\":2}' > /session/new.json && cp /session/new.json /mnt/state.json" },
        {},
      );
      const sibling = await shell.execute({ command: "cat /mnt/secret.txt" }, {});

      expect(write).toMatchObject({ exitCode: 0 });
      expect(read).toMatchObject({ stdout: "{\"count\":1}\n", exitCode: 0 });
      expect(copy).toMatchObject({ exitCode: 0 });
      expect(sibling.exitCode).not.toBe(0);
      expect(await readFile(backingFile, "utf8")).toBe("{\"count\":2}\n");
    });
  });

  it("emits bash tool events through the tool content policy", async () => {
    await withTempDir(async (dir) => {
      const session = await new LocalSessionStore(resolveLocalHostPaths({ dataDir: dir }, dir)).getOrCreate({
        id: "chat",
      });
      const events: any[] = [];

      const runtime = await justBashSandbox()({
        workspace: localSessionWorkspace(session),
        files: session.files,
        emit: async (event) => {
          events.push(event);
        },
      });
      const shell = runtime.shellTool();
      await (shell as any).execute(
        { command: "export SECRET_TOKEN=abc123 && echo ok" },
        { toolCallId: "call_bash" },
      );

      expect(events.find((event) => event.type === "harness.runtime.command.succeeded")).toMatchObject({
        metadata: {
          command: "export SECRET_TOKEN=abc123 && echo ok",
          exitCode: 0,
          durationMs: expect.any(Number),
        },
      });
      expect(events.find((event) => event.type === "harness.tool_call.started")).toMatchObject({
        metadata: {
          toolName: "bash",
          toolCallId: "call_bash",
          caller: "runtime",
          input: expect.objectContaining({ captured: true, preview: expect.stringContaining("echo ok") }),
        },
      });
      expect(events.find((event) => event.type === "harness.tool_call.succeeded")).toMatchObject({
        metadata: {
          toolName: "bash",
          toolCallId: "call_bash",
          caller: "runtime",
          durationMs: expect.any(Number),
          output: expect.objectContaining({ captured: true, preview: expect.stringContaining("ok") }),
        },
      });
      const outputPreview = events.find((event) => event.type === "harness.tool_call.succeeded")
        ?.metadata?.output?.preview;
      expect(outputPreview).not.toContain("SECRET_TOKEN");
      expect(outputPreview).not.toContain("abc123");
    });
  });

  it("lets js-exec call configured tools through the runtime tool bridge", async () => {
    await withTempDir(async (dir) => {
      const host = localHost({ dataDir: dir });
      const session = await host.sessions.getOrCreate({ id: "tool-bridge" });
      const events: any[] = [];
      const prepared = await host.prepareTurn({
        session,
        turnId: "turn_1",
        persistentDirs: [],
      });
      const runtime = await prepared.createSandbox({
        tools: {
          add: tool({
            description: "Add two numbers.",
            inputSchema: z.object({ a: z.number(), b: z.number() }),
            execute: async ({ a, b }) => ({ sum: a + b }),
          }),
        },
        emit: async (event) => {
          events.push(event);
        },
      });
      const shell = runtime.shellTool() as any;

      const result = await shell.execute({
        command:
          "js-exec -c 'if (typeof tools !== \"undefined\" && typeof tools.add === \"function\") console.log((await tools.add({a:3,b:4})).sum)' | grep '^7$'",
      }, {});

      expect(result).toMatchObject({ exitCode: 0, stdout: "7\n" });
      const started = events.find(
        (event) => event.type === "harness.tool_call.started" && event.payload?.toolName === "add",
      );
      expect(started).toMatchObject({
        occurrenceId: expect.any(String),
        payload: {
          callId: expect.any(String),
          caller: "runtime",
          toolName: "add",
          args: { type: "harness.runtime_tool.args", value: { a: 3, b: 4 } },
          callIndex: 1,
        },
        metadata: {
          toolName: "add",
          toolCallId: expect.any(String),
          caller: "runtime",
          input: expect.objectContaining({ captured: true }),
        },
      });
      const succeeded = events.find(
        (event) => event.type === "harness.tool_call.succeeded" && event.payload?.toolName === "add",
      );
      expect(succeeded).toMatchObject({
        occurrenceId: started.occurrenceId,
        payload: {
          callId: started.payload.callId,
          caller: "runtime",
          toolName: "add",
          args: { type: "harness.runtime_tool.args", value: { a: 3, b: 4 } },
          result: { sum: 7 },
          callIndex: 1,
          durationMs: expect.any(Number),
        },
        metadata: {
          toolName: "add",
          toolCallId: started.payload.callId,
          caller: "runtime",
          output: expect.objectContaining({ captured: true }),
        },
      });
    });
  });

  it("does not expose configured tools to js-exec when the runtime tool bridge is disabled", async () => {
    await withTempDir(async (dir) => {
      const host = localHost({ dataDir: dir });
      const session = await host.sessions.getOrCreate({ id: "tool-bridge-disabled" });
      const events: any[] = [];
      const prepared = await host.prepareTurn({
        session,
        turnId: "turn_1",
        persistentDirs: [],
      });
      const runtime = await prepared.createSandbox({
        tools: {
          add: tool({
            description: "Add two numbers.",
            inputSchema: z.object({ a: z.number(), b: z.number() }),
            execute: async ({ a, b }) => ({ sum: a + b }),
          }),
        },
        runtime: { toolBridge: false },
        emit: async (event) => {
          events.push(event);
        },
      });
      const shell = runtime.shellTool() as any;

      const result = await shell.execute({
        command:
          "js-exec -c 'if (typeof tools !== \"undefined\" && typeof tools.add === \"function\") console.log((await tools.add({a:3,b:4})).sum)' | grep '^7$'",
      }, {});

      expect(result.exitCode).not.toBe(0);
      expect(
        events.filter((event) => event.type.startsWith("harness.tool_call.") && event.payload?.toolName === "add"),
      ).toHaveLength(0);
    });
  });

  it("adds runtime tool bridge system hints only when the bridge is enabled", async () => {
    await withTempDir(async (dir) => {
      const host = localHost({ dataDir: dir });
      const session = await host.sessions.getOrCreate({ id: "tool-bridge-hints" });
      const prepared = await host.prepareTurn({
        session,
        turnId: "turn_1",
        persistentDirs: [],
      });
      const tools = {
        add: tool({
          description: "Add two numbers.",
          inputSchema: z.object({ a: z.number(), b: z.number() }),
          execute: async ({ a, b }) => ({ sum: a + b }),
        }),
      };

      const enabled = await prepared.createSandbox({ tools });
      const disabled = await prepared.createSandbox({ tools, runtime: { toolBridge: false } });
      const bashDisabled = await prepared.createSandbox({ tools, runtime: { bash: false } });

      expect(enabled.systemHints().join("\n")).toContain("tools.add");
      expect(enabled.systemHints().join("\n")).toContain("js-exec");
      expect(disabled.systemHints().join("\n")).not.toContain("tools.add");
      expect(disabled.systemHints().join("\n")).not.toContain("js-exec");
      expect(bashDisabled.systemHints().join("\n")).not.toContain("tools.add");
      expect(bashDisabled.systemHints().join("\n")).not.toContain("js-exec");
    });
  });
});

it("refuses null structural copies before any chmod fallback and preserves the source", async () => {
  await withTempDir(async dir => {
    const session = await new LocalSessionStore(resolveLocalHostPaths({ dataDir: dir }, dir)).getOrCreate({ id: "null-boundary" });
    await session.files.writeText("/session/source", "keep");
    const fs = await buildWorkspaceFs(localSessionWorkspace(session), []);
    const chmod = vi.spyOn(fs, "chmod").mockResolvedValue(undefined);
    await expect(fs.mv("/session/source", "/dev/null")).rejects.toThrow(/Cannot move the synthetic/);
    await expect(fs.cp("/session/source", "/dev/null")).rejects.toThrow(/Cannot copy the synthetic/);
    expect(chmod).not.toHaveBeenCalled(); expect((await session.files.read("/session/source")).text()).toBe("keep");
    expect(await fs.readFile("/dev/null")).toBe(""); expect((await fs.stat("/dev/null")).isFile).toBe(false);
  });
});
it("preserves historical direct-shell runtime-tool replay scope across fresh sandboxes", async () => {
  await withTempDir(async dir => {
    const host = localHost({ dataDir: dir, sandbox: "in-process" }); const session = await host.sessions.getOrCreate({ id: "direct-replay" });
    const prepared = await host.prepareTurn({ session, turnId: "same-turn", persistentDirs: [] });
    const execute = vi.fn(async () => ({ sum: 999 }));
    const find = vi.fn(query => query.scope?.parentToolCallId === "runtime_bash" && query.callIndex === 1
      ? { kind: "completed" as const, result: { sum: 7 } } : { kind: "none" as const });
    for (const toolCallId of [undefined, ""]) {
      const runtime = await prepared.createSandbox({
        tools: { add: tool({ inputSchema: z.object({ a: z.number(), b: z.number() }), execute }) }, runtimeToolReplay: { find },
      });
      try {
        const shell = runtime.shellTool() as any;
        const result = await shell.execute({ command: "js-exec -c 'console.log((await tools.add({a:3,b:4})).sum)'" }, toolCallId === undefined ? {} : { toolCallId });
        expect(result).toMatchObject({ stdout: "7\n", exitCode: 0 });
      } finally { await runtime.dispose?.(); }
    }
    expect(execute).not.toHaveBeenCalled(); expect(find).toHaveBeenCalledTimes(2);
  });
});

it.each([
  "/dev/null/", "/dev/null///", "/dev//null/", "/dev/./null/",
  "/dev/../dev/null/", "/dev/null/.", "///dev///null///", "dev/null/", "./dev/null/", "../../dev/null/",
])("refuses structural null aliases before cross-mount mutation: %s", async alias => {
  await withTempDir(async dir => {
    const session = await new LocalSessionStore(resolveLocalHostPaths({ dataDir: dir }, dir)).getOrCreate({ id: "null-alias" });
    await session.files.writeText("/session/source", "keep");
    const fs = await buildWorkspaceFs(localSessionWorkspace(session), []);
    const chmod = vi.spyOn(fs, "chmod").mockResolvedValue(undefined);
    const write = vi.spyOn(fs, "writeFile"), remove = vi.spyOn(fs, "rm");
    expect(fs.resolvePath("/", alias)).toBe("/dev/null");
    await expect(fs.mv("/session/source", alias)).rejects.toThrow(/Cannot move the synthetic/);
    await expect(fs.cp("/session/source", alias)).rejects.toThrow(/Cannot copy the synthetic/);
    await expect(fs.mv(alias, "/session/destination")).rejects.toThrow(/Cannot move the synthetic/);
    await expect(fs.cp(alias, "/session/destination")).rejects.toThrow(/Cannot copy the synthetic/);
    expect(chmod).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
    expect((await session.files.read("/session/source")).text()).toBe("keep");
    expect(await fs.exists("/session/destination")).toBe(false); expect(await fs.readFile("/dev/null")).toBe("");
  });
});

it("keeps neighboring paths protected and explicit /dev mounts under their own policy", async () => {
  await withTempDir(async dir => {
    const session = await new LocalSessionStore(resolveLocalHostPaths({ dataDir: dir }, dir)).getOrCreate({ id: "null-alias-policy" });
    await session.files.writeText("/session/source", "keep");
    const fs = await buildWorkspaceFs(localSessionWorkspace(session), []);
    await expect(fs.cp("/session/source", "/dev/nullish/")).rejects.toThrow(/Unmanaged harness path/);
    expect((await session.files.read("/session/source")).text()).toBe("keep");
    const mounted = new InMemoryFs(); fs.mount("/dev", mounted);
    await fs.cp("/session/source", "/dev/./null/");
    expect(await mounted.readFile("/null")).toBe("keep");
    await fs.mv("/session/source", "/dev/null///");
    expect(await fs.exists("/session/source")).toBe(false); expect(await mounted.readFile("/null")).toBe("keep");
  });
});
it("does not treat a shell-relative managed dev/null file as the synthetic endpoint", async () => {
  await withTempDir(async dir => {
    const session = await new LocalSessionStore(resolveLocalHostPaths({ dataDir: dir }, dir)).getOrCreate({ id: "relative-null-alias" });
    const runtime = await justBashSandbox()({ workspace: localSessionWorkspace(session), files: session.files });
    try {
      const result = await (runtime.shellTool() as any).execute({ command: "mkdir -p dev; printf keep >dev/null; mv dev/null kept; cp kept copied; cat copied" }, {});
      expect(result).toMatchObject({ stdout: "keep", stderr: "", exitCode: 0 });
    } finally { await runtime.dispose?.(); }
  });
});

it.each(["/dev", "/dev/", "/dev///", "///dev//", "/dev/.", "/dev/null/..", "dev/", "./dev/", "../../dev/", "/"])(
  "refuses synthetic directory structural aliases before any mutation: %s", async alias => {
    await withTempDir(async dir => {
      const session = await new LocalSessionStore(resolveLocalHostPaths({ dataDir: dir }, dir)).getOrCreate({ id: "synthetic-directory" });
      await session.files.writeText("/session/source", "keep");
      const fs = await buildWorkspaceFs(localSessionWorkspace(session), []);
      const chmod = vi.spyOn(fs, "chmod").mockResolvedValue(undefined);
      const write = vi.spyOn(fs, "writeFile"), remove = vi.spyOn(fs, "rm"), make = vi.spyOn(fs, "mkdir");
      await expect(fs.mv(alias, "/session/destination")).rejects.toThrow(/Cannot move the synthetic/);
      await expect(fs.cp(alias, "/session/destination", { recursive: true })).rejects.toThrow(/Cannot copy the synthetic/);
      await expect(fs.mv("/session/source", alias)).rejects.toThrow(/Cannot move the synthetic/);
      await expect(fs.cp("/session/source", alias)).rejects.toThrow(/Cannot copy the synthetic/);
      expect(chmod).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled(); expect(make).not.toHaveBeenCalled();
      expect(await fs.exists("/session/destination")).toBe(false);
      expect((await session.files.read("/session/source")).text()).toBe("keep");
      expect(await fs.readdir("/dev")).toEqual(["null", "urandom", "zero"]);
    });
  },
);

it("refuses null-source copies without creating or truncating managed files", async () => {
  await withTempDir(async dir => {
    const session = await new LocalSessionStore(resolveLocalHostPaths({ dataDir: dir }, dir)).getOrCreate({ id: "null-copy-contract" });
    await session.files.writeText("/session/existing", "keep");
    const runtime = await justBashSandbox()({ workspace: localSessionWorkspace(session), files: session.files });
    try {
      const shell = runtime.shellTool() as any;
      for (const destination of ["existing", "absent"]) {
        const result = await shell.execute({ command: `cp /dev/null /session/${destination}` }, {});
        expect(result.exitCode).not.toBe(0); expect(result.stderr).toMatch(destination === "existing" ? /cannot safely determine whether/ : /Cannot copy the synthetic/);
      }
      expect((await session.files.read("/session/existing")).text()).toBe("keep");
      await expect(session.files.read("/session/absent")).rejects.toThrow();
      expect(await shell.execute({ command: ": > /session/existing; : > /session/absent" }, {})).toMatchObject({ exitCode: 0 });
      expect((await session.files.read("/session/existing")).text()).toBe("");
      expect((await session.files.read("/session/absent")).text()).toBe("");
    } finally { await runtime.dispose?.(); }
  });
});

it("delegates explicit /dev directory mounts to their own structural policy", async () => {
  await withTempDir(async dir => {
    const session = await new LocalSessionStore(resolveLocalHostPaths({ dataDir: dir }, dir)).getOrCreate({ id: "mounted-dev-directory" });
    const fs = await buildWorkspaceFs(localSessionWorkspace(session), []);
    const mounted = new InMemoryFs({ "/null": "application-owned" }); fs.mount("/dev", mounted);
    await fs.cp("/dev/", "/session/copied", { recursive: true });
    expect(await fs.readFile("/session/copied/null")).toBe("application-owned");
    // MountableFs itself refuses moving an explicit mount point before copying it.
    await expect(fs.mv("/dev/.", "/session/moved")).rejects.toThrow(/EBUSY: mount point/);
    expect(await fs.exists("/session/moved")).toBe(false);
    expect(await mounted.readFile("/null")).toBe("application-owned");
  });
});

it("serves bounded synthetic zero/random endpoints without host device access", async () => {
  await withTempDir(async dir => {
    const host = localHost({dataDir: dir, sandbox: "in-process"});
    const session = await host.sessions.getOrCreate({id: "devices"});
    const prepared = await host.prepareTurn({session, turnId: "devices", persistentDirs: []});
    const runtime = await prepared.createSandbox({tools: {}});
    const shell = runtime.shellTool() as any;
    expect(await shell.execute({command: "head -c 4 /dev/zero | wc -c"}, {})).toMatchObject({stdout: expect.stringContaining("4"), exitCode: 0});
    expect(await shell.execute({command: "head -c 4 /dev/urandom | wc -c"}, {})).toMatchObject({stdout: expect.stringContaining("4"), exitCode: 0});
    const fs = await buildWorkspaceFs(localSessionWorkspace(session as LocalHarnessSession), []);
    expect(await fs.readFileBuffer("/dev/zero")).toEqual(new Uint8Array(65536));
    const a = await fs.readFileBuffer("/dev/urandom"), b = await fs.readFileBuffer("/dev/urandom");
    expect(a.byteLength).toBe(65536); expect(a).not.toEqual(b);
    await expect(fs.mv("/dev/zero", "/session/z")).rejects.toThrow(/synthetic/);
    await expect(fs.cp("/dev/urandom", "/session/r")).rejects.toThrow(/synthetic/);
  });
});

it.each(["local", "virtual"] as const)("runs process substitution on the %s host", async (kind) => {
  await withTempDir(async (dir) => {
    const host = kind === "local"
      ? localHost({ dataDir: dir, sandbox: "in-process" })
      : virtualHost({ fs: new InMemoryFs() });
    const session = await host.sessions.getOrCreate({ id: "process-substitution" });
    await session.files.writeText("/session/a.txt", "b\na\n");
    await session.files.writeText("/session/b.txt", "c\na\n");
    const prepared = await host.prepareTurn({ session, turnId: "turn_1", persistentDirs: [] });
    const runtime = await prepared.createSandbox({});
    try {
      const shell = runtime.shellTool() as any;
      expect(await shell.execute({ command: "diff <(sort a.txt) <(sort b.txt)" }, {}))
        .toMatchObject({ stdout: "2c2\n< b\n---\n> c\n", stderr: "", exitCode: 1 });
      expect(await shell.execute({ command: "yes | head -2" }, {}))
        .toMatchObject({ stdout: "y\ny\n", stderr: "", exitCode: 0 });
      const temp = await shell.execute({ command: "mktemp -p /session" }, {});
      expect(temp.exitCode).toBe(0);
      expect(temp.stdout).toMatch(/^\/session\//);

    } finally {
      await runtime.dispose?.();
    }
  });
});

it.each(["local", "virtual", "subprocess"] as const)("keeps bounded scratch for one turn only on %s", async (kind) => {
  await withTempDir(async (dir) => {
    const host = kind === "virtual" ? virtualHost({ fs: new InMemoryFs() }) : localHost({ dataDir: dir, sandbox: kind === "subprocess" ? "subprocess" : "in-process" });
    const session = await host.sessions.getOrCreate({ id: "scratch" });
    const prepared = await host.prepareTurn({ session, turnId: "first", persistentDirs: [] });
    const runtime = await prepared.createSandbox({});
    try {
      const shell = runtime.shellTool() as any;
      expect(await shell.execute({ command: 'echo x > /tmp/scratch.txt; echo rc=$?; cat /tmp/scratch.txt' }, {})).toMatchObject({ stdout: "rc=0\nx\n", exitCode: 0 });
      expect(await shell.execute({ command: 'cat /tmp/scratch.txt' }, {})).toMatchObject({ stdout: "x\n" });
      expect(await shell.execute({ command: 'f=$(mktemp); echo x > "$f"; cat "$f"; d=$(mktemp -d); test -d "$d"' }, {})).toMatchObject({ stdout: "x\n", exitCode: 0 });
    } finally { await runtime.dispose?.(); }
    const second = await host.prepareTurn({ session, turnId: "second", persistentDirs: [] });
    const next = await second.createSandbox({});
    try { expect(await (next.shellTool() as any).execute({ command: 'test ! -e /tmp/scratch.txt' }, {})).toMatchObject({ exitCode: 0 }); }
    finally { await next.dispose?.(); }
  });
});

it("caps scratch at 16 MiB and reclaims overwritten/deleted bytes", async () => {
  await withTempDir(async (dir) => {
    const session = await new LocalSessionStore(resolveLocalHostPaths({ dataDir: dir }, dir)).getOrCreate({ id: "scratch-cap" });
    const fs = await buildWorkspaceFs(localSessionWorkspace(session), []);
    await fs.writeFile("/tmp/full", new Uint8Array(16 * 1024 * 1024));
    await expect(fs.writeFile("/tmp/overflow", "x")).rejects.toThrow(/ENOSPC/);
    await fs.writeFile("/tmp/full", "x");
    await fs.writeFile("/tmp/other", "y");
    await fs.rm("/tmp/full");
    expect(await fs.readFile("/tmp/other")).toBe("y");
  });
});

it("pins just-bash 3.6.0 rm -rf read-only success and redirect abort (fail loudly on upstream fix)", async () => {
  await withTempDir(async (dir) => {
    const session = await new LocalSessionStore(resolveLocalHostPaths({ dataDir: dir }, dir)).getOrCreate({ id: "upstream" });
    const skill = path.join(session.paths.root, ".agents", "skills", "pinned");
    await mkdir(skill, { recursive: true });
    await writeFile(path.join(skill, "SKILL.md"), "keep");
    const runtime = await justBashSandbox()({ workspace: localSessionWorkspace(session), files: session.files });
    try {
      const shell = runtime.shellTool() as any;
      expect(await shell.execute({ command: 'rm -rf /.agents/skills/pinned; echo rc=$?' }, {})).toMatchObject({ stdout: "rc=0\n", exitCode: 0 });
      expect(await readFile(path.join(skill, "SKILL.md"), "utf8")).toBe("keep");
      const denied = await shell.execute({ command: 'echo x > /etc/x; echo after' }, {});
      expect(denied.exitCode).not.toBe(0);
      expect(denied.stdout).not.toContain("after");
    } finally { await runtime.dispose?.(); }
  });
});

it("keeps workspace aliases and read-only runtime mounts beneath /tmp authoritative over scratch", async () => {
  await withTempDir(async dir => {
    const session = await new LocalSessionStore(resolveLocalHostPaths({ dataDir: dir }, dir)).getOrCreate({ id: "tmp-alias" });
    const workspace = localSessionWorkspace(session);
    const originalSession = workspace.mounts.find(m => m.mountPath === "/session")!;
    const external = path.join(dir, "external");
    await mkdir(external);
    await writeFile(path.join(external, "note"), "readonly");
    const aliased = { ...workspace, mounts: [...workspace.mounts, { ...originalSession, mountPath: "/tmp/lc-t1/session" }] };
    const mounts = [{ mountPath: "/tmp/lc-t1/runtime", backingPath: external, mode: "ro" as const }];
    const fs = await buildWorkspaceFs(aliased, mounts);
    await fs.writeFile("/tmp/lc-t1/session/kept", "managed");
    expect(await fs.readFile("/session/kept")).toBe("managed");
    expect(await fs.readFile("/tmp/lc-t1/runtime/note")).toBe("readonly");
    await expect(fs.writeFile("/tmp/lc-t1/runtime/note", "bad")).rejects.toThrow(/read-only/);
    await fs.writeFile("/tmp/scratch", "ephemeral");
    await fs.createExclusive("/tmp/atomic", { mode: 0o600 });
    expect(await fs.readFile("/tmp/scratch")).toBe("ephemeral");
    const next = await buildWorkspaceFs(aliased, mounts);
    expect(await next.exists("/tmp/scratch")).toBe(false);
    expect(await next.exists("/tmp/atomic")).toBe(false);
    expect(await next.readFile("/tmp/lc-t1/session/kept")).toBe("managed");
  });
});
