# Inside a private network

Run the app beside its internal tools and databases, and let it reach hosted
LittleDB over outbound HTTPS. LittleDB does not call into the app: no public
app address or inbound firewall rule is needed for this client connection.
Your tools, authentication and database drivers remain in your app.

## What crosses the boundary

| Outbound activity | Information crossing to/from LittleDB |
| --- | --- |
| Trace ingest | Traces, spans, scores, timings, usage and captured content |
| Version resolution | Subject/channel, sticky session identity, bootstrap/schema; selected content/version back |
| Feedback | User signals, optional comments/corrections/selections |
| Eval worker | Claims/input/version back; results, scores and traces out |
| Optional features | Workflow plans/definitions and managed-memory content |

Allow your LittleDB URL through the app's egress policy. Provider calls and
your tools' own network requests have their own destinations; configuring the
LittleDB transport does not configure those. LittleDB can select the prompt
and model slot/id that your code permits. It does not change tool code or
grant database access. Validate content with a schema and enforce permissions
and sensitive side effects inside the tools.

## Set up scopes and review policy

1. In the app's API-key settings, choose the intended project and `ingest` plus
   `read`. The app preset with only `ingest` can send traces but cannot resolve.
   Add feedback/eval permissions only for the features this process uses.
2. Set effective project/subject autonomy to `review` so each change requires a
   person. Check for subject overrides; do not assume the default is review.
3. Inject `LITTLEDB_URL` (your LittleDB URL) and `LITTLEDB_API_KEY` through the
   service environment, then configure transport before Node starts.
4. Connect with a retained live-content file and local memory if required.

The documented project API expresses review mode as follows. This helper
defines the operation; call it only for an authorized policy change:

```ts
import type { LittleDB } from "@little-stack/littledb";

export async function requireReview(db: LittleDB) {
  return db.request("PATCH", "/settings", {
    policy: { autonomy: { mode: "review" } },
  });
}
```

A client factory can stay independent of an HTTP framework:

```ts
import { littleDBFromEnv } from "@little-stack/littledb";

export function internalClient(proxyAwareFetch?: typeof fetch) {
  return littleDBFromEnv({
    dir: ".little-harness/littledb",
    ...(proxyAwareFetch ? { fetch: proxyAwareFetch } : {}),
    onError(error, context) {
      console.warn(context.operation, error instanceof Error ? error.message : "LittleDB error");
    },
  });
}
```

Protect retained content and memory with the app's filesystem permissions.
`dir` holds the last live versions and the chats LittleDB has not taken, after
`redact`; no key or provider credential. Leave it out if chats must not be on
that disk. When you erase someone, empty its `unsent` too. Test restart behavior for
the model configuration as well as the prompt. Await `db.shutdown()` after
stopping workers when the service exits.

## Company proxy and CA configuration

The library uses the app's `fetch`; it never restarts the process or replaces
its dispatcher. Configure either a proxy-aware `fetch` passed to the client,
or Node's environment-proxy support before process startup.

| Variable | Meaning |
| --- | --- |
| `NODE_USE_ENV_PROXY=1` | Opt the app's built-in fetch into environment proxy routing |
| `HTTPS_PROXY` / `HTTP_PROXY` | Approved proxy URL; inject credentials without logging it |
| `NO_PROXY` | Comma-separated hosts deliberately reached directly |
| `NODE_EXTRA_CA_CERTS` | Approved company PEM CA file for HTTPS inspection |
| `NODE_OPTIONS=--use-system-ca` | Use system trust on Node versions supporting this option |

Environment proxy support needs Node 22.21.0+ on the 22 line or 24.5.0+.
Lowercase proxy variables are supported too. Percent-encode reserved `@`, `:`,
`/` and spaces in proxy credentials. Set variables in the process launcher,
not an application-loaded `.env` after Node has initialized fetch. Correct
expired certificates and hostname mismatches; a CA file does not fix those.
On an older runtime, provide the app's explicitly configured transport.

The CLI automatically starts with proxy support when proxy variables
exist and `NODE_USE_ENV_PROXY` is unset. It preserves an explicit setting and
piped input. CLI startup does not alter a separately launched app. Use
`--verbose` for CLI diagnostics.

```sh
npx @little-stack/littledb@alpha whoami --verbose
```

Use synthetic values when testing proxy configuration locally.

## Connection proof and diagnostic answers

Use `await db.check({ timeoutMs: 5_000 })` to check the app connection. It sends empty `POST /v1/ingest` and
`GET /v1/subjects`, validates JSON shapes and proves both scopes. It neither
retries nor flushes or alters the resolve breaker. It creates no project data;
authentication may update key-usage records. Timeout is per request.
Offline returns `ok` and `offline: true` without proving service access.

| Answer | Interpretation/action |
| --- | --- |
| HTTP `401` | Credential refused; check the selected project/key. |
| `forbidden` / missing `ingest` or `read` | Request the named permission through the app's normal approval flow. |
| `unexpected_response` | A response did not match LittleDB, possibly a sign-in/block page; check your LittleDB URL and proxy/filter allowlist. |
| `proxy_unused` | Proxy variables exist but Node connected directly; opt in before startup and inspect deliberate `NO_PROXY` bypasses. |
| `proxy_auth` | Proxy authentication refused (407); check injected credentials and encoding. |
| `proxy_refused` | CONNECT was refused; the destination may need allowlisting. |
| `proxy_unreachable` | Proxy host/port could not be reached. |
| `tls` | Inspect CA trust, certificate dates and hostnames. |
| `unreachable` | LittleDB destination could not be reached. |
| `unknown` | Inspect the safe message/hint; avoid inventing a specific network diagnosis. |

Network `LittleDBError` retains `status: 0`, `code` (`network` or `timeout`)
and original `cause`, with `problem` and `hint` for diagnosis. Log the sanitized message
and hint, not the raw cause, body, proxy URL or environment. An explicit custom
fetch or intentional `NO_PROXY` path is not labeled an unused proxy.

## Content that can leave

By default traces can contain the user's message, reply, model messages,
tool input/output and errors. Database rows returned by tools can therefore
leave through both tool spans and later model messages. Credentials are not
automatically uploaded from your environment, but a tool or log that returns
them can put them in captured content.

| Control | Boundary |
| --- | --- |
| Harness `trace.redaction.metadataKeys` | Mask named fields in captured data; include numeric sensitive fields and known trigger fields |
| Harness `trace.redaction.values` | Mask listed known strings, including free text |
| Harness content flags | Omit selected tool input/output, model messages and reasoning; tool-result content can also occur in model messages |
| Tracer/managed trace `captureContent: false` | Omit captured content while retaining structure/numbers |
| Tracing World `captureContent: false` | Omit content and upload a structural, incomplete plan |
| Client `redact` | Mask admitted content fields before queue/send, after Harness redaction |
| Harness `memory: { sourceDir }` | Keep a fixed local memory folder in the Harness workspace |

Structure is not anonymized. Session/user ids, names, model/provider, timings,
usage and errors can still matter. Workflow `stepPath` and enclosing
`branchOf` paths can contain encoded parallel item keys even with capture off;
use nonsensitive keys. Known Harness storage-limit omissions are marked
unavailable; a partial preview must not be treated as full evidence.

The client hook covers trace input/output/metadata/trigger sender/label;
span input/output/attributes/error message; score comment/metadata; feedback
text/expected/metadata/selection text; outcome label/metadata; and eval
output/error/score comments.
It cannot change structural ids, parent links, score values, usage or roles.
`redactStrings` visits content strings and object keys, not numbers/booleans.
Keep masked keys distinct or the item is withheld. Return valid owned JSON
synchronously, including after an in-place edit; returning nothing is a failure.

Throwing, async, invalid JSON/schema, structural changes and key collisions
fail closed. Queued items increment `dropped` and reach `onError` with
`operation: "redact"`; feedback and outcome calls reject; eval completion reports a fixed
withheld-output failure. Other valid items can still send. Fixed diagnostics
contain no content or hook exception. Keep hooks small: they run on the app path.

This boundary does not cover resolve bootstrap/schema/session ids, workflow
plan uploads, agent-made definitions, managed memory or `db.request` bodies.
Review each separately. Mask reply and feedback-selection text consistently;
changed keys/offsets can make selections fail to anchor. Masked inputs replay
as masked text, reducing what experiments can test.

A synthetic masking check

```ts
import assert from "node:assert/strict";
import { redactStrings } from "@little-stack/littledb";
import { testLittleDB } from "@little-stack/littledb/testing";

const t = testLittleDB({
  redact: redactStrings(text => text.replaceAll("invented-sensitive-text", "[masked]")),
});
t.db.ingest({ traces: [{
  id: "test-trace", startTime: Date.now(), input: "invented-sensitive-text",
}] });
await t.db.shutdown();
assert.ok(!JSON.stringify(t.requests).includes("invented-sensitive-text"));
assert.equal(t.traces.get("test-trace")?.input, "[masked]");
```

## Evaluate inside the network

Run `db.evalWorker` or `db.workflowEvalWorker` in the same network as the app.
It claims work outbound; LittleDB never needs to call its tools. Tool code and
provider keys remain local, while input, result, scores and captured traces
cross the boundary. Isolate evaluation state and side effects; running inside
the network does not make a candidate safe to access real records.
Increase `pollIntervalMs` for the network or schedule `runOnce()` as appropriate.
See [improve.md](improve.md) for pins, leases and shutdown behavior.

## Cached resolution, outages and offline mode

Tracing uses an in-memory queue, normally batched about once a second, bounded
to 10,000 items by default. The oldest overflow items drop; retryable batches
get up to five attempts, non-retryable refusals fewer. `stats()` and `onError`
report loss. With a `dir`, a batch LittleDB did not take waits on disk and is sent
later. A process crash still loses what is only in memory.

Resolution caches ordinary answers about 30 seconds, sticky answers up to an
hour, and revalidates open sessions about every 30 seconds on a turn. It keeps
sessions through promotions but can move them after rollback/withdrawal.
Only live answers become last-known fallback, not trial/holdout candidates.
On failure it uses the retained live answer, then code bootstrap. Invalid
content also falls back and reports why. Persistence errors reach `onError`.

After repeated network/server resolve failures, the default breaker opens
for a cooldown (three failures, 30 seconds), serving fallback without another
network wait. Options include `breakerFailures`, `breakerCooldownMs`,
`resolveCacheTtlMs`, `revalidateMs` and `timeoutMs`. The first uncached request
can still wait for its timeout; this is not zero-latency outage handling.
Warnings are rate-limited by operation/problem, and warnings include
dropped-item/attempt details. Monitor them instead of assuming delivery.

With `LITTLEDB_URL` unset, `littleDBFromEnv` is explicitly offline and does not
contact LittleDB; managed memory is local. With a configured URL but an outage,
the online client uses fallback and retries delivery. In either case the app
can keep answering from code/retained content, subject to its own model/tool
availability. Decide explicitly whether your app must stop when untraced.
See the live [private-network guide](https://little-stack.dev/docs/littledb/private-network).
