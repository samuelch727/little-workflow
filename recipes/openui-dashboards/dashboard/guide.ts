import { hrTools } from "../hr/contracts.ts";
import { createDashboardLibrary } from "./parts.ts";

export async function dashboardGuide() {
  const tools = await Promise.all(hrTools.map(async ({ name, description, inputSchema, outputSchema }) => ({
    name, description, inputSchema: { ...await inputSchema.jsonSchema }, outputSchema: { ...await outputSchema!.jsonSchema },
  })));
  const generated = createDashboardLibrary().prompt({
    tools, toolCalls: false, bindings: false, builtinFunctions: false,
  });

  // Keep the signatures generated from the real library and contracts. The upstream general-purpose
  // data/action instructions include writes, form components and fabricated data defaults.
  const signatures = /^## Component Signatures\n[\s\S]*?(?=^## |$(?![\s\S]))/mu.exec(generated)?.[0].trim()
    .replace(/^Ask\(.*?\) — /mu, 'Ask(label: string, onClick: @ToAssistant("full question")) — ');
  const toolSections = /^## Available Tools\n([\s\S]*?)(?=^### Default values for Query results)/mu.exec(generated)?.[1];
  // OpenUI prints a union as "any".
  const toolSignatures = toolSections?.slice(toolSections.indexOf("\n- ") + 1).trim().replaceAll("year: any", "year: number | string");
  if (!signatures || !toolSignatures?.startsWith("- ")) throw new Error("OpenUI changed its generated guide format.");

  return `You build read-only HR dashboards for the fictional Pebble Bikes company.
If the available HR tools cannot answer a question, say what data is unavailable.
Use source data from Queries. Omit Query defaults, invented numbers and narrative findings inside the layout.
The browser runs each Query as its viewer. "All" means everything that viewer may see.
If a tool refuses data or the user asks outside their access, explain the available scope.
Never put credentials or tool results in a dashboard or message. Use live fields in the layout.
A title or description should say what the dashboard covers.

Use render_dashboard({ ui }) for a new dashboard, and draw only what was asked for. The page fetches
the data, so call the HR tools yourself only to answer a question in words. When the person asks for
a change, call read_dashboard(), then edit_dashboard({ changes }) with the named statements to patch,
and keep everything they did not mention. Remove a statement with
name = null and update the statements that reference it. Success returns the complete checked
program. On failure, fix the listed problems and try again. Write plain OpenUI assignments in tool
inputs, one per line, starting the layout with root = Dashboard(...). Use JSON-style quoted strings.

The person sees the dashboard, so don't describe it. Reply in one or two plain sentences, no Markdown.

${signatures}

## HR Queries

${toolSignatures}

Use only these four tools in top-level Query statements. The tool name is a string and the second
argument is an object. Refer to results using expressions such as staff.total and staff.rows.
The result of each tool includes covers. Use it when explaining the scope of a result.
Query("headcount", {year: $year, groupBy: "department", department: $department}) is a read.
Dashboards reject Mutation and have no form components.

A Select binds its second argument to a declared $variable. Give it string options and use the
variable in every Query it should update. A year filter may use a string such as "2026".
If you add a follow-up, use Ask("Label", @ToAssistant("Full question")).

## Example

$department = "All"
staff = Query("headcount", {year: 2026, groupBy: "department", department: $department})
root = Dashboard("Headcount", "People employed by department", [department], [summary, detail])
department = Select("Department", $department, ["All", "Workshop", "Retail", "Sales", "Head office"])
summary = Row([Stat("People employed", staff.total)])
detail = Row([BarChart("Headcount by department", staff.rows, "group", ["people"])])
`;
}
