import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";

export const gapKinds = ["source-fallback", "glob", "extends-fallback", "bare-package"] as const;
export type GapKind = typeof gapKinds[number];

/** Real compiler/Git fixtures whose complete read set is absent from the metafile. */
export async function evidenceFixture(kind: GapKind, names: string[]) {
  const root = await mkdtemp(join(tmpdir(), "agent-evidence-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "commit.gpgsign=false", "-c", `core.hooksPath=${join(root, ".git", "no-hooks")}`, "-c", "user.name=Synthetic CI", "-c", "user.email=ci@example.com", ...args], {
    cwd: root, stdio: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" },
  });
  try {
    await writeFile(join(root, "package.json"), '{"type":"module"}');
    await writeFile(join(root, "tsconfig.json"), kind === "extends-fallback" ? '{"extends":"./base"}' : "{}");
    let source: string; let changed: string;
    if (kind === "source-fallback") {
      await mkdir(join(root, "shared"));
      await writeFile(join(root, "shared", "choice.ts"), 'export const value = "runtime v1";');
      await writeFile(join(root, "shared", "choice.js"), 'export const value = "runtime v2";');
      source = 'import {value} from "../shared/choice"; export default {config:{system:value}};';
      changed = join(root, "shared", "choice.ts");
    } else if (kind === "glob") {
      await mkdir(join(root, "models"));
      for (const name of ["a", "b"]) await writeFile(join(root, "models", `${name}.js`), 'export const value = "runtime v1";');
      source = 'const load = (name: string) => import(`../models/${name}.js`); export default {config:{system:async()=>{try{return(await load("b")).value}catch{return"runtime v2"}}}};';
      changed = join(root, "models", "b.js");
    } else if (kind === "extends-fallback") {
      await writeFile(join(root, "base"), '{"compilerOptions":{"useDefineForClassFields":false}}');
      await writeFile(join(root, "base.json"), '{"compilerOptions":{"useDefineForClassFields":true}}');
      source = 'class Base {get value(){return"runtime v1"}set value(_value:string){}} class Child extends Base {value="runtime v2"} export default {config:{system:new Child().value}};';
      changed = join(root, "base");
    } else {
      const pkg = join(root, "node_modules", "fixture-pkg"); await mkdir(pkg, { recursive: true });
      await writeFile(join(pkg, "package.json"), '{"main":"../../model-a.ts"}');
      for (const [name, value] of [["a", "runtime v1"], ["b", "runtime v2"]]) await writeFile(join(root, `model-${name}.ts`), `export const value=${JSON.stringify(value)};`);
      source = 'import {value} from "fixture-pkg"; export default {config:{system:value}};';
      changed = join(pkg, "package.json");
    }
    for (const name of names) { await mkdir(join(root, name)); await writeFile(join(root, name, "agent.ts"), source); }
    git("init", "--initial-branch=main", "--template="); git("add", "."); git("commit", "-m", "evidence fixture");
    return {
      root,
      async change(staged: boolean) {
        if (kind === "bare-package") await writeFile(changed, '{"main":"../../model-b.ts"}');
        else await rm(changed);
        if (staged) git("add", "-u");
      },
      dispose: () => rm(root, { recursive: true, force: true }),
    };
  } catch (error) { await rm(root, { recursive: true, force: true }); throw error; }
}

export async function runtimeResult(bundle: string): Promise<string> {
  const system = (await import(`data:text/javascript;base64,${Buffer.from(bundle).toString("base64")}`)).default.harness.config.system;
  return typeof system === "function" ? await system() : system;
}
