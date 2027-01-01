import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";

// `npm run own` takes the sample company out of this app and gives it the name of yours. It deletes what only the sample
// needs, and puts the files in `own/` in the place of the others. Run it once, before you change anything.

/** What only the sample needs. */
const gone = [
  "world", "practice", "company",
  "agents/assistant/world", "agents/assistant/cases", "agents/assistant/checks", "agents/assistant/triggers", "agents/assistant/skills/sales-numbers",
  ...["find_orders", "stock_levels", "staff_directory", "add_order_note"].map(tool => `agents/assistant/tools/${tool}.ts`),
  "agents/assistant/evals/no-private-reason.json", "agents/assistant/evals/right-answer.json",
  // These play the stand-in model, which knows only the sample.
  ...readdirSync("tests").filter(file => !["app.ts", "accounts.check.ts", "office.check.ts", "workflows.check.ts"].includes(file)).map(file => `tests/${file}`),
];

/** Changes a file, and fails when what it looks for isn't there. */
function change(file: string, ...parts: [was: RegExp, is: string][]) {
  let text = readFileSync(file, "utf8");
  for (const [was, is] of parts) {
    if (text.search(was) < 0) throw new Error(`${file} was changed: ${was} is not in it.`);
    text = text.replace(was, () => is);
  }
  writeFileSync(file, text);
}

async function nameOfCompany() {
  const said = process.argv.slice(2).join(" ").trim();
  if (said || !process.stdin.isTTY) return said;
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  console.log("This takes the bike company out of the app: its tools, its data, its practice chats and the tests that need them.\nYou can't take that back here. Press Ctrl+C to keep them.");
  const name = await terminal.question("What is your company called? ");
  terminal.close();
  return name.trim();
}

if (!existsSync("own")) throw new Error("The sample company is gone already. The company's name is in lib/brand.ts.");
const company = await nameOfCompany();
if (!company) throw new Error('Say what your company is called: npm run own -- "Acme"');

change("lib/brand.ts", [/"Pebble Assistant"/u, JSON.stringify(company)]);
change("package.json", [/ *"practice": .*\n/u, ""], [/ *"own": .*\n/u, ""]);
change("README.md", [/^# Pebble Assistant/u, `# ${company} team assistant`], [/<!-- sample -->[\s\S]*?<!-- \/sample -->\n*/gu, ""]);
change("tsconfig.json", [/,\s*"own"/u, ""]);
change(".env.example", [/# Allows `npm run practice`.*\n# LITTLEDB_PRACTICE_URL=\n\n/u, ""]);
for (const each of gone) rmSync(each, { recursive: true, force: true });
cpSync("own", ".", { recursive: true });
rmSync("own", { recursive: true });
rmSync("own.ts");

console.log(`This is the app of ${company} now. What is yours to fill in:

  agents/assistant/company.ts   what the assistant knows of your systems
  lib/company.ts                the words and icons on the pages
  lib/company-data.ts           what the app answers and writes
  agents/assistant/policy.md    your rules, for LittleDB's reviewer
`);
if (existsSync("data")) console.log("The folder data still has the accounts and chats from before. Delete it to start with none.");
if (existsSync(".env.local")) {
  const { connected, leaveSample } = await import("./connect.ts");
  if (connected()) await leaveSample();
  console.log("Run npm run deploy to bring the change to LittleDB. The new instructions wait there until you approve them.");
} else console.log("Run npm start to let LittleDB run the assistant. Without it, put a model into model.ts and run npm run dev.");
