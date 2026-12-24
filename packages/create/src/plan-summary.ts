import type { FileChange, SetupPlan } from "./setup-transaction.js";

const count = (number: number, noun: string) => `${number} ${noun}${number === 1 ? "" : "s"}`;
const sections = ["scripts", "dependencies", "devDependencies"] as const;

/** Name what a merge adds to or changes in an existing package.json. */
function packageChanges({ before, after }: FileChange): string {
  const [old, next] = [before, after].map(text => JSON.parse(text ?? "{}") as Record<string, Record<string, string> | undefined>);
  const changes = sections.flatMap(section => {
    const names = Object.keys(next![section] ?? {}).filter(name => old![section]?.[name] !== next![section]![name]);
    return names.length ? [`${section} ${names.join(", ")}`] : [];
  });
  return changes.length ? ` (${changes.join("; ")})` : "";
}

/** A person decides from this. `--plan` prints every file as JSON. */
export function planSummary({ root, files, warnings, conflicts }: SetupPlan): string {
  const created = files.filter(file => file.before === null);
  const merged = files.filter(file => file.before !== null);
  const groups = new Map<string, number>();
  for (const { path } of created) {
    const slash = path.indexOf("/");
    const name = slash === -1 ? path : path.slice(0, slash + 1);
    groups.set(name, (groups.get(name) ?? 0) + 1);
  }
  const list = (title: string, lines: string[]) => lines.length ? [title, ...lines.map(line => `  ${line}`)] : [];
  return [
    root,
    ...list(`Adds ${count(created.length, "file")}:`, created.length
      ? [[...groups].map(([name, files]) => name.endsWith("/") ? `${name} (${files})` : name).join(", ")] : []),
    ...list(`Changes ${count(merged.length, "file")}:`,
      merged.map(file => file.path + (file.path === "package.json" ? packageChanges(file) : ""))),
    ...list("Warnings:", warnings),
    ...list("Conflicts:", conflicts),
    ...(files.length ? ["Use --plan to see every file."] : []),
    "",
  ].join("\n");
}
