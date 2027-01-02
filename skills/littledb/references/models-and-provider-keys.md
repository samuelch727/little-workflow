# Models and provider keys

Separate three decisions: which model/version runs, who pays for that call,
and where its credential comes from. Inspect the app's effective selection
and the installed SDK instead of assuming a model change also supplies a key.

## Payer and failure semantics

`resolution.model` names a `provider/model`, a payer (`paidBy`) and the source
of the choice: the version, agent setting or project default.

| Payer | App resolver behavior |
| --- | --- |
| `key` | Construct the installed provider with its key from this app's key lookup |
| `credits` | Construct it against the configured LittleDB model gateway |

An own-key choice with a missing/blank key fails with `ModelUnavailableError`
naming the required variable. It never retries the call on credits. A credits
choice without `credits` gateway configuration also fails. Missing provider
factories and malformed ids fail explicitly. Do not silently switch payer,
model, gateway or credential scope to make a failed turn appear successful.

For a hosted managed agent, the runtime supplies its model wiring. For an app
running inside your network, install/configure the provider factories and
transport there. Logging a resolver error does not authorize new credentials,
credit purchases or changes to the project's allowed-model list.

## Provider keys and configuration boundaries

Provider keys live in the LittleDB app under Settings → Model providers, at
project or organization scope. `model-connections` in the CLI manages the same
list with a management key. When LittleDB itself calls a model, it uses
the project's key for that provider first, then the organization's, then a
key set on the server. Those service-side callers are the reviewer, the
review gate, AI judges, complaint grouping, guardrail checks and the LittleDB
agent; selecting a model in your app does not rewire them. Keep
project-specific access at project scope and shared access at organization
scope. Provider keys are service-managed credentials, distinct from an app's
local environment and from its tracing API key. Do not copy provider values
into code or reports.

The SDK implements local key lookup and a gateway adapter for your app's own
model calls; it does not read provider keys saved in Settings. A local
`createModelResolver` sees only the `keys` you pass, or `process.env`.

For the app resolver, `PROVIDER_KEYS` from `@little-stack/littledb/models`
contains these exact names:

| Provider | Environment/key lookup name |
| --- | --- |
| `deepseek` | `DEEPSEEK_API_KEY` |
| `anthropic` | `ANTHROPIC_API_KEY` |
| `openai` | `OPENAI_API_KEY` |
| `google` | `GOOGLE_GENERATIVE_AI_API_KEY` |
| `xai` | `XAI_API_KEY` |

Other provider names derive `<PROVIDER>_API_KEY`, uppercasing and replacing
hyphens with underscores: `fireworks` reads `FIREWORKS_API_KEY` and `vertex`
reads `VERTEX_API_KEY`. `keys` can be a map or lookup function; it defaults
to `process.env`. That naming rule does not install a provider: the matching
factory must also exist in `providers`.

Use the authorized secret facility for the process or agent. Managed-agent
secret values enter through stdin/hidden input; see
[managed-agents.md](managed-agents.md). Management, project tracing, provider
and browser-user signing credentials are different kinds of key.

### Gemini, Vertex AI and Fireworks AI

| Provider | Key | Model id |
| --- | --- | --- |
| `google` (Gemini API) | A Google AI Studio key | `google/gemini-3.8-flash` |
| `vertex` (Google Vertex AI) | A service account's JSON key, and a location such as `global`, `us`, `eu` or `us-central1`. The account needs the role `roles/aiplatform.user`. | `vertex/google/gemini-3.8-flash`, with the maker's name after `vertex/` |
| `fireworks` (Fireworks AI) | A Fireworks API key | `fireworks/accounts/fireworks/models/glm-5p4`, the whole name |

LittleDB signs a token that lasts an hour with the service account and sends
only that to Google. Google's and Fireworks' own models have a public price
that LittleDB knows. Another maker's model on Vertex AI needs a price under
Settings, Model prices.

An app that resolves models itself passes a factory for each provider. For
Vertex AI, put the JSON key on one line in `VERTEX_API_KEY`:

```ts
import { createVertex } from "@ai-sdk/google-vertex/edge";

const vertex = ({ apiKey }: { apiKey?: string }) => {
  const { project_id, client_email, private_key } = JSON.parse(apiKey!);
  const provider = createVertex({
    project: project_id, location: "global",
    googleCredentials: { clientEmail: client_email, privateKey: private_key },
  });
  return (id: string) => provider(id.replace(/^google\//, ""));
};
```

To add a provider from a terminal, see `model-connections add` in
[cli.md](cli.md).

## Select models with the CLI

Use your LittleDB URL through `LITTLEDB_URL` and the intended project's
credential. `models` also accepts `--littledb-url`; selection details and safe
credential handling are in [cli.md](cli.md).

| Intent | Exact syntax |
| --- | --- |
| Inspect allowed/effective choices | `npx @little-stack/littledb@alpha models list` |
| Add an own-key choice | `npx @little-stack/littledb@alpha models add <provider/model> --own-key [--default]` |
| Add a credits choice | `npx @little-stack/littledb@alpha models add <provider/model> --credits [--default]` |
| Remove a choice | `npx @little-stack/littledb@alpha models rm <provider/model>` |
| Propose a selection | `npx @little-stack/littledb@alpha models use <provider/model> --agent <agent> [--harness <slug>] [-m <reason>]` |
| Ask for an immediate switch | `npx @little-stack/littledb@alpha models use <provider/model> --agent <agent> --now [-m <reason>]` |
| Override one branch on your key | `npx @little-stack/littledb@alpha models use <provider/model> --agent <agent> --branch <branch>` |
| Clear that branch override | `npx @little-stack/littledb@alpha models use default --agent <agent> --branch <branch>` |
| Set a model for one audience | `npx @little-stack/littledb@alpha models use <provider/model> --agent <agent> --for <group>=<value> [--person <id>] [--reasoning <level>] [--json]` |
| Set only reasoning for an audience | `npx @little-stack/littledb@alpha models use --agent <agent> --for <group>=<value> --reasoning <level> [--json]` |
| Clear one audience's override | `npx @little-stack/littledb@alpha models use default --agent <agent> --for <group>=<value> [--json]` |
| Inspect audience overrides | `npx @little-stack/littledb@alpha models who --agent <agent> [--cursor <token>] [--json]` |

The parser lowercases model ids on add and on use without an audience selector. Pick exactly one payer flag;
omission can preserve an existing payer or default to own-key. `--default`
changes the project default; it does not necessarily replace a version's
explicit model. Removing the final choice is refused. Removing another choice
does not force agents already running it to switch.

With a terminal sign-in, the person who signed in approves each `models add`,
`models rm` and `models limit` in the browser. They need to be an owner or
admin. The command prints a link, opens the page and waits; the list changes
only after they approve it there. Leave that decision to them. Use `--reason <text>` to say why. With `--no-wait` the command prints
the link and exits, so check the result with `approvals status <id>`. An
organization key that may change settings saves the list at once.

Without `--branch` or an audience selector, use targets the harness (`--harness` or agent name),
opening a proposal subject to evidence/policy. `--now` requests immediate
promotion; if nothing is live, the service can record an initial setting.
Do not use it merely to avoid a pending review. A branch operation instead
sets `LITTLEDB_MODEL`, an own-key branch secret, for its next message.
`default` with a branch removes that secret. Do not combine branch and
immediate/proposal modes or infer semantics from ignored extra flags.

For audience overrides, repeat `--for` to require every group value and include
the required groups with `--person`. Use a management key and omit `--now`,
`--branch` and `--message`. The command replaces the entire choice for exactly
that audience. Use `default` as the model argument to remove the override.

`littledb models fit <agent>` shows an agent's comparison settings and fits.
With a management key, use `--mode off|ask|auto`, `--yes developer|app`,
`--each <group|person>`, repeatable `--may <model>`, or `--max-cost <number|any>`
to update the supplied settings. In `auto` mode LittleDB switches to the
candidate and goes back if outcomes get worse. In `ask` mode `--yes` selects
the developer or an admin for that audience in your app. `--may` replaces the
candidate list. Use a cost ratio of at least `1`, or `--max-cost any` to clear
the ceiling.
To start one comparison, pass the same audience selectors as `models use`.
Use `models fit show <id>` to see paired chat answers and any monitoring results
or reason for going back. Use `yes <id>` or `no <id>` to decide, and `stop <id>`
to stop one. Use `no` on a live fit to remove its model override and `yes` after
`no` to restore it. Each command supports `--json`. Chat text is included in
`show` output. Qualify an agent named after a review command with `harness:`,
for example `models fit harness:show`.
The service checks the reasoning level against the selected model.

## Resolve a model in code

Import `createModelResolver` from the `/models` entry point. Pass installed
provider factories (for example `createDeepSeek` from `@ai-sdk/deepseek`) as
`providers`. Pass the resulting function to `managedHarness({ resolveModel })`
and its `turnOptions` to Harness. Your code can omit a concrete model so the
project's selection supplies it.

This complete synthetic example proves own-key lookup and fail-closed payer
handling without loading a provider or sending any request:

```ts
import assert from "node:assert/strict";
import { createModelResolver, ModelUnavailableError } from "@little-stack/littledb/models";

const resolveModel = createModelResolver({
  providers: {
    deepseek: (settings) => (id) => ({ id, configured: settings.apiKey !== undefined }),
  },
  keys: { DEEPSEEK_API_KEY: "invented-test-placeholder" },
});
const decision = { id: "deepseek/synthetic-model", paidBy: "key", source: "project" } as const;
const model = resolveModel(decision);
assert.equal(model.id, "synthetic-model");
assert.equal(model.configured, true);
assert.equal(resolveModel(decision), model);
assert.throws(
  () => resolveModel({ ...decision, paidBy: "credits" }),
  ModelUnavailableError,
);
const missingKey = createModelResolver({ providers: { deepseek: () => (id) => ({ id }) }, keys: {} });
assert.throws(() => missingKey(decision), /DEEPSEEK_API_KEY/);
```

The resolver caches constructed models by id and payer. For credits, configure
`credits: { baseURL, apiKey?, fetch? }` using the gateway connection supplied
for your project. It appends the provider segment to the base URL; a binding
may supply a custom fetch. Do not guess the gateway URL from your LittleDB URL
or put gateway credentials in a browser. A project's gateway credential is
not the same as its tracing key.

LittleDB credits never store a reply at OpenAI. For an OpenAI model on credits,
set `providerOptions.openai.store` to `false`, for example with
`defaultSettingsMiddleware` from `ai`. Otherwise a turn that calls a tool fails
on its next model call.

A named `models` slot selected by content wins over a resolved model. Without
`resolveModel`, Harness keeps its code model unless a named slot overrides it.
The resolved `provider/model` is managed separately from ordinary prompt
content; record the returned decision rather than reconstructing payer from
a prompt string. Verify `resolution.model` when debugging which choice ran.

### Parked turns

A parked turn records the model id, payer and selection source. Continuation
reconstructs it through the same resolver without asking for today's project
model. Promotions, a fresh client and repeated parking do not replace it.
Keep the resolver configured across restarts. Missing resolvers and invalid
saved descriptors fail instead of substituting a new model.

New pins also record when no resolved model was used, preserving a code model
or slot if a resolver is added later. Older named-slot pins remain usable;
an older prompt-only pin with no saved decision cannot safely resume through
a resolver and is refused. Treat that as an explicit compatibility issue.

## Credits, caps and compute recording

| Intent | Exact syntax |
| --- | --- |
| Inspect credit/usage account | `npx @little-stack/littledb@alpha credits` |
| Set user/project currency caps | `npx @little-stack/littledb@alpha credits caps [--user-day <usd-or-off>] [--project-month <usd-or-off>]` |
| Set agent model-call rate cap | `npx @little-stack/littledb@alpha credits caps --agent-minute <n-or-off>` |
| Configure automatic top-up | `npx @little-stack/littledb@alpha credits auto --below <usd> --amount <usd>` |
| Turn automatic top-up off | `npx @little-stack/littledb@alpha credits auto off` |
| Create a checkout link | `npx @little-stack/littledb@alpha credits buy <usd>` |
| Inspect/request compute mode | `npx @little-stack/littledb@alpha credits compute [off\|record\|credits]` |

Set at least one cap flag; `off` removes that cap. The first two cap flags
are monetary; the third bounds calls per minute. A checkout link is not a
completed payment. Automatic top-up changes account behavior and needs its
own authorization; do not enable it to make a smoke pass.

Hosted LittleDB also charges credits for the chat files it keeps, by size and
exact time, for projects on their own model key too. `credits` lists them as
`stored files`. Out of credit, new files are refused with
`insufficient_credits` and stored ones stay readable.

Accepted compute syntax does not prove a billing mode is enabled: service
policy can reject `credits`. Do not infer charges, prices, free allocations
or balance from the parser. Inspect model usage in the app for the selected
project; preserve payer/model/version identities when investigating a failure.
Do not reproduce financial figures from CLI output in this reference.

## Agent limits

`npx @little-stack/littledb@alpha limits <agent>` reads settings; supplying
numeric flags patches only those fields:

| Flag | What it bounds |
| --- | --- |
| `--turns-per-user-per-minute` | User turn rate |
| `--turns-per-user-per-day` | Daily user turns |
| `--new-users-per-address-per-hour` | Anonymous-user creation by address |
| `--turns-per-connection-per-minute` | Connection turn rate |
| `--max-turn-seconds` | Turn duration |
| `--max-steps` | Optional model steps per turn. Use `none` to clear the setting. |
| `--compute-seconds-per-user-per-day` | Daily compute seconds per user |

These are independent of credit caps and tool authorization. Respect a refused
limit or unavailable model; do not bypass it by changing identity or payer.
Model/provider/credit public pages were not live at verification; use the
[LittleDB docs root](https://little-stack.dev/docs/littledb) and the live
[guardrails guide](https://little-stack.dev/docs/littledb/guardrails).
