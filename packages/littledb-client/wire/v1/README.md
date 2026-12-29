# LittleDB wire contract v1

Use the JSON Schema 2020-12 files in `schemas/` to validate the JSON sent or received by the SDK. Each file has a stable ID and can be loaded locally. Version `v1` only gains optional fields.

Each JSON file directly under `fixtures/` records one exchange. Point the client at a stub, run the operation named by the fixture, compare the method, path including its query, selected headers and parsed body, then return the fixture response. The `expect` object records the number of attempts and the public result, callback observation or error. A null request body means the client sent no body. The ingest start/finish and score writes run in order on one client, as do the four feedback revisions. The outcome create, repeat, correction, stale write, mixed batch and retraction also run in order. The worker claim, heartbeat and completion are one run, followed by an empty poll. Keep the callback running through one heartbeat. The retry cases return the same error on every attempt. The retry delays use zero as the random draw for the exporter's jitter. Use the fake key shown in the fixtures.

Run `pnpm --filter @little-stack/littledb test src/wire.test.ts` from the repository root. Run `pnpm --filter @little-stack/littledb wire:update` to regenerate the schemas from the SDK's Zod definitions.

`redaction.json` contains the TypeScript SDK's field classification and synthetic redaction vectors. The same `wire:update` command runs the TypeScript gate with each named test hook and records the admitted value or its failure reason and field. The TypeScript tests check for drift, and the Python tests use the file to check their field table and gate.

## Rules that need code

- A score needs a value or a label. [Invalid body](fixtures/invalid/score-without-value-or-label.json)
- Feedback needs a trace ID or a session ID. [Invalid body](fixtures/invalid/feedback-missing-target.json)
- A feedback revision requires a stable feedback ID. [Invalid body](fixtures/invalid/feedback-missing-revision-id.json)
- Feedback needs thumbs, a rating, a comment, at least one survey answer, or an action. [Invalid body](fixtures/invalid/feedback-missing-signal.json)
- An action is what someone did in the app. Trim it, then check its length of 1 through 200. It goes on its own: only the target, `spanId`, `userId`, `id`, `revision` and `metadata` may go with it. [Mixed body](fixtures/invalid/feedback-action-with-thumbs.json)
- A rating runs from 1 through its scale, which defaults to 5. A numeric survey answer runs from 1 through its required scale. [Explicit rating scale](fixtures/invalid/feedback-rating-outside-scale.json), [default rating scale](fixtures/invalid/feedback-rating-outside-default-scale.json), [survey answer](fixtures/invalid/feedback-answer-outside-scale.json)
- A selection needs a quote, JSON pointer path or application-defined reference. Its start offset must be at or below its end offset if both appear. [Missing locator](fixtures/invalid/feedback-selection-missing-locator.json), [reversed offsets](fixtures/invalid/feedback-selection-reversed-offsets.json)
- Selection and anchor strings reject lone UTF-16 surrogates. Selection offsets and SDK string length limits count UTF-16 code units. JSON Schema length keywords count Unicode code points. Apply the surrogate pattern in Unicode mode. [Lone surrogate](fixtures/invalid/feedback-selection-lone-surrogate.json), [UTF-16 length](fixtures/invalid/feedback-tag-too-many-utf16-units.json)
- Feedback accepts up to ten tags before deduplication. Trim each tag before checking its length of 1 through 50 UTF-16 units, then keep the first occurrence of each trimmed string. [Blank tag](fixtures/invalid/feedback-blank-trimmed-tag.json), [normalized tags](fixtures/feedback-create.json)
- An outcome needs exactly one non-null target, `sessionId` or `traceId`. [Missing target](fixtures/invalid/outcome-missing-target.json), [both targets](fixtures/invalid/outcome-both-targets.json)
- An outcome needs a non-null value or label. Zero and an empty label are valid. [Invalid body](fixtures/invalid/outcome-missing-value-or-label.json)
- A non-null amount needs a currency. A currency may appear on its own. Use a current or historical ISO 4217 code from the schema. [Missing currency](fixtures/invalid/outcome-amount-without-currency.json), [unrecognized code](fixtures/invalid/outcome-invalid-currency.json)
- Outcome request string length limits count UTF-16 code units. The text pattern rejects lone surrogates in Unicode mode. [Invalid length](fixtures/invalid/outcome-name-too-many-utf16-units.json)
- An outcome timestamp string must name a valid date in the Gregorian calendar. [Invalid date](fixtures/invalid/outcome-invalid-occurred-at.json)
- A context threshold is a positive safe integer token count or a percentage string between 1% and 100% inclusive. The percentage is an unsigned decimal immediately followed by `%` and may omit the zero before the decimal point. [Malformed percentage](fixtures/invalid/context-invalid-percent.json), [percentage out of range](fixtures/invalid/context-percent-outside-range.json), [invalid token count](fixtures/invalid/context-point-not-positive-integer-or-percent.json)
- When both context thresholds use the same unit, `prepareAt` must be lower than `compressAt`. An omitted `compressAt` compares as `"90%"`. An omitted or false `prepareAt` skips the comparison. [Equal thresholds](fixtures/invalid/context-prepare-at-compress.json), [above default](fixtures/invalid/context-prepare-above-default.json)
- If present, a context policy's summary model must contain something after trimming whitespace. [Invalid body](fixtures/invalid/context-blank-summary-model.json)

A feedback or outcome retraction puts the percent-encoded ID in the path and an optional nonnegative safe integer `revision` in the query. The worker percent-encodes the run ID and echoes the claim's attempt in the heartbeat and completion when the server supplied one.

A worker claim can include `tools` (`"safe"` or `"live"`, default `"live"` when absent), and a completion can include `toolStubs` with a nonnegative `stubbedToolCalls` count and an `unmarkedTools` list.

## Derived values

`vectors.json` gives exact IDs and user tokens. Hash the UTF-8 bytes with SHA-256 and use the first 32 lowercase hex digits for all three ID types. A score uses `scr_` followed by the hash of trace ID, span ID (empty if absent), name and source joined by LF. Feedback uses `fb_` followed by the hash of the compact JSON array `[userId, messageId]`. With a selection, append quote, start, path and ref to the array, using JSON null for each omitted field. An outcome uses `out_` followed by the hash of the stored session key and measurement name joined by LF. Preserve the original Unicode in all three algorithms.

The `lut4` vectors contain public test data. The SDK encodes compact UTF-8 JSON as unpadded base64url. Claims appear in the order `sub`, `aud`, `iat`, `exp`, `jti`, `use`, `op`, `keys`, `name`, `roles`. Omit absent optional claims and omit the default chat `use`. Derive a 48-byte key with HKDF-SHA384, an empty salt, and the UTF-8 info string `littledb/user-token/lut4/v1`. Append the unpadded base64url HMAC-SHA384 of `lut4.<payload>` as the third segment. Verification checks the received bytes and claims for the intended connection, time and purpose. The signed token is expired at `exp`, and changing the payload invalidates the signature.

For a `lut4` chat token with parameters, append the `sealed` claim after the other claims before encoding and signing the payload. Its string value is the canonical unpadded base64url encoding of the following bytes in order.

1. A fresh random 16-byte salt.
2. A fresh random 12-byte IV.
3. The AES-256-GCM ciphertext followed by its 16-byte authentication tag.

Derive the 32-byte AES key with HKDF-SHA384 from the UTF-8 user secret, the salt above, and the UTF-8 info string `littledb/user-token/lut4/sealed/v1`. The plaintext is the compact UTF-8 JSON of `{"params": <object>}`. The additional authenticated data is the UTF-8 output of `JSON.stringify([info, sub, aud, iat, exp])`. Use the original `aud` claim, including its order and shape if it is an array. The test-memory signer uses `littledb/test-memory/lut4/sealed/v1` as its info string in both places.

Verification rejects the whole token if `sealed` cannot be decoded or authenticated, or if its plaintext fails to decode to a JSON object with an object-valued `params` property. `lut3` and delete tokens reject `sealed`. Both `lut3` and `lut4` reject the reserved `chat` claim.

Optional `roles` is an array of backend-verified names matching `[a-z0-9][a-z0-9._-]{0,62}`. Preserve order and duplicates, including an explicitly empty array. Omitting the claim preserves earlier token bytes. The complete token must fit in 24,000 characters. Only use roles from a successfully verified token. The changed-roles vector modifies the list while retaining the original signature and must fail verification.
