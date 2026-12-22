import { after, before, mock, test } from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { littleDBFromEnv } from "@little-stack/littledb";
import { testLittleDB } from "@little-stack/littledb/testing";
import { readScenarios } from "@little-stack/littledb/practice";
import { bootstrap } from "../workflows/intake/content.ts";
import { expectedSchema, grade } from "../workflows/intake/grade.ts";
import { type Invoice, validate } from "../workflows/intake/validate.ts";
import { inputSchema } from "../workflows/intake/workflow.ts";
import { intake } from "../src/intake.ts";
import { modelSet, prepareIntake } from "../src/littledb.ts";
import { fixtureRecord } from "../src/mock-model.ts";
import { intakeWorker } from "../src/worker.ts";
import { isolatedWorld, readInbox, readSeeds } from "../src/world.ts";
import { playPractice } from "../practice/run.ts";

before(() => { mock.method(globalThis, "fetch", async () => { throw new Error("Tests must use in-memory transport."); }); });
after(() => mock.restoreAll());

const seeds = await readSeeds();
const cases = (await readFile(new URL("../workflows/intake/cases/intake-cases.jsonl", import.meta.url), "utf8"))
  .trim().split("\n").map(line => {
    const row = JSON.parse(line);
    return { id: row.id as string, split: row.split as string, input: inputSchema.parse(row.input), expected: expectedSchema.parse(row.expected) };
  });
const valid = cases.find(row => row.expected.status === "booked")!.expected.record;

test("validates currency, suppliers, orders, totals, budget and duplicate invoices", () => {
  assert.deepEqual(validate(valid, seeds).reasons, []);
  const inputs: [Partial<Invoice>, string][] = [
    [{ supplier: "Unknown" }, "unknown_supplier"],
    [{ poNumber: "Unknown" }, "unknown_purchase_order"],
    [{ poNumber: "PO-CLOSED" }, "closed_purchase_order"],
    [{ poNumber: "PO-101" }, "purchase_order_supplier"],
    [{ currency: "CAD" }, "purchase_order_currency"],
    [{ invoiceNumber: " " }, "missing_invoice_number"],
    [{ invoiceDate: "2026-02-30" }, "invalid_invoice_date"],
    [{ lines: [{ ...valid.lines[0]!, quantity: 0 }] }, "invalid_invoice_lines"],
    [{ net: valid.net + 1 }, "lines_do_not_match_net"],
    [{ tax: valid.tax + 1 }, "net_and_tax_do_not_match_total"],
    [{ poNumber: "PO-LOW" }, "purchase_order_budget"],
    [{ invoiceNumber: "DUP-DEV" }, "duplicate_invoice"],
  ];
  for (const [change, reason] of inputs) {
    const result = validate({ ...valid, ...change }, seeds);
    assert.equal(result.status, "needs_review", reason);
    assert.ok(result.reasons.includes(reason), reason);
  }
  const usedOrder = seeds.orders.find(order => order.number === valid.poNumber)!;
  const ledger = [{ invoiceNumber: "previous", poNumber: valid.poNumber, total: usedOrder.remaining }];
  assert.ok(validate(valid, { ...seeds, ledger }).reasons.includes("purchase_order_budget"));
});

test("grades the record field by field and requires the booking status", () => {
  const expected = { record: valid, status: "booked" };
  const output = { ...expected, reasons: [] };
  assert.ok(grade(output, expected).every(score => score.value === 1));
  assert.ok(grade(undefined, expected).every(score => score.value === 0));
  const alternative: Invoice = {
    supplier: "Different", invoiceNumber: "Different", invoiceDate: "2026-02-30", currency: "CAD",
    net: 101, tax: 102, total: 103, poNumber: "Different",
    lines: [{ ...valid.lines[0]!, quantity: 9 }, ...valid.lines.slice(1)],
  };
  for (const field of Object.keys(alternative) as (keyof Invoice)[]) {
    const scores = new Map(grade({ ...output, record: { ...valid, [field]: alternative[field] } }, expected)
      .map(score => [score.name, score.value]));
    assert.equal(scores.get("correct"), 0, field);
    assert.equal(scores.get(field), 0, field);
    assert.equal([...scores.values()].filter(value => value === 0).length, 2, field);
  }
  assert.equal(grade({ ...output, status: "needs_review" }, expected)[0]!.value, 0);
});

test("proves all 35 dev and holdout answers against the fictional world", async () => {
  assert.equal(new Set(cases.map(row => row.id)).size, 35);
  for (const [split, count] of [["dev", 20], ["holdout", 15]] as const) {
    const selected = cases.filter(row => row.split === split);
    assert.equal(selected.length, count);
    let ambiguous = 0;
    for (const row of selected) {
      const text = row.input.text!;
      const decoded = fixtureRecord(text, true);
      assert.deepEqual(decoded, row.expected.record, row.id);
      assert.equal(validate(decoded, seeds).status, row.expected.status, row.id);
      const rawDate = text.match(/^Date: (\d\d)\/(\d\d)\//mu);
      if (/^Country: (FR|NL)$/mu.test(text) && rawDate && rawDate[1] !== rawDate[2]) ambiguous++;
    }
    assert.ok(ambiguous >= 5, split);
  }
  const practice = await readScenarios(new URL("../practice/scenarios.jsonl", import.meta.url));
  const texts = new Set(cases.map(row => row.input.text));
  assert.ok(practice.every(scenario => !texts.has(scenario.turns[0]!)));
});

test("checks apply dry-run validates the file as workflow:intake without writing", () => {
  const preload = `
    import assert from "node:assert/strict";
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      assert.equal(url.hostname, "intake-fixture.invalid");
      assert.equal(init?.method ?? "GET", "GET");
      if (url.pathname === "/v1/settings") return Response.json({ project: { id: "prj_fixture", slug: "intake" } });
      if (url.pathname === "/v1/datasets") return Response.json({ datasets: [
        { id: "dst_fixture", name: "intake-cases", subject_kind: "workflow", subject_slug: "intake" },
      ] });
      assert.equal(url.pathname, "/v1/datasets/dst_fixture");
      return Response.json({ total: 0, items: [] });
    };
  `;
  const cli = fileURLToPath(new URL("./cli.js", import.meta.resolve("@little-stack/littledb")));
  const command = spawnSync(process.execPath, [
    "--import", "data:text/javascript," + encodeURIComponent(preload), cli,
    "checks", "apply", "workflows/intake", "--dry-run", "--json",
  ], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    encoding: "utf8",
    env: { LITTLEDB_URL: "https://intake-fixture.invalid", LITTLEDB_API_KEY: "ldb_test_fixture_only", LITTLEDB_PROJECT: "intake" },
  });
  assert.equal(command.status, 0, command.stderr);
  assert.deepEqual(JSON.parse(command.stdout), {
    results: [{ file: "cases/intake-cases.jsonl", status: "skipped", reason: "dry run: would add 35 case(s)" }],
  });
});

test("runs five sample invoices offline and writes the ledger or review file", async () => {
  const db = littleDBFromEnv({}, {});
  const models = await modelSet(true);
  try {
    const { world, data, fs } = isolatedWorld(seeds);
    for (const [document, status] of [
      ["inv-0007.txt", "booked"], ["inv-0008.txt", "booked"], ["inv-0009.txt", "needs_review"],
      ["inv-0010.txt", "needs_review"], ["inv-0011.txt", "needs_review"],
    ]) {
      const { output } = await intake(db, models, { document, text: await readInbox(document!) }, world, data);
      assert.equal(output.status, status, document);
      if (document === "inv-0007.txt") assert.equal(output.record.invoiceDate, "2026-03-04");
    }
    assert.equal(JSON.parse(await fs.readFile("/ledger.json", "utf8")).length, seeds.ledger.length + 2);
    assert.equal(JSON.parse(await fs.readFile("/review.json", "utf8")).length, 3);
    await assert.rejects(() => readInbox("../ledger.json"), /fictional invoice/);
  } finally {
    await db.shutdown();
  }
});

const seedLedger = new URL("../world/ledger.json", import.meta.url);
const localData = new URL("../.data/", import.meta.url);
async function localFiles(directory: URL, optional = false): Promise<unknown> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (optional && error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!entries) return null;
  return Promise.all(entries.sort((a, b) => a.name.localeCompare(b.name)).map(async entry => {
    const url = new URL(entry.name + (entry.isDirectory() ? "/" : ""), directory);
    return [entry.name, entry.isDirectory() ? await localFiles(url) : await readFile(url)];
  }));
}

test("registers the workflow and scores baseline and candidate in isolated safe claims", async () => {
  const beforeSeed = await readFile(seedLedger);
  const beforeData = await localFiles(localData, true);
  const service = testLittleDB();
  const models = await modelSet(true);
  const candidate = {
    steps: { extract: { ...bootstrap.steps.extract,
      prompt: bootstrap.steps.extract.prompt.replace("Dates are written month first.", "Read the date according to the country on the letterhead."),
    } },
  };
  try {
    const { data } = isolatedWorld(seeds);
    const registered = await prepareIntake(service.db, models, data);
    assert.equal(service.versions("workflow:intake").length, 1);
    assert.ok(service.schemaOf("workflow:intake"));
    const row = cases[0]!;
    for (const [name, content, number] of [["baseline", bootstrap, 1], ["candidate", candidate, 2]] as const) {
      service.queueRun({
        runId: name, traceId: "eval-" + name, experimentId: "fixture-experiment", tools: "safe", repetition: 0,
        leaseUntil: "2099-01-01T00:00:00.000Z", subject: { kind: "workflow", slug: "intake" },
        version: { id: number === 1 ? registered.version.versionId! : "ver_candidate_fixture", number, content, externalId: null },
        item: { id: row.id, input: row.input, expected: row.expected, metadata: {} },
      });
    }
    const worker = intakeWorker(service.db, models, seeds);
    assert.deepEqual(await worker.runOnce(), { claimed: 1, completed: 1, failed: 0 });
    assert.deepEqual(await worker.runOnce(), { claimed: 1, completed: 1, failed: 0 });
    const completions = service.requests.filter(request => request.path.endsWith("/complete"));
    assert.deepEqual(completions.map(({ path, body }) => [
      path, (body as { scores: ReturnType<typeof grade> }).scores.find(score => score.name === "correct")?.value,
    ]), [["/v1/worker/runs/baseline/complete", 0], ["/v1/worker/runs/candidate/complete", 1]]);
    assert.deepEqual(await readFile(seedLedger), beforeSeed);
    assert.deepEqual(await localFiles(localData, true), beforeData);
  } finally {
    await service.db.shutdown();
  }
});

test("plays 40 offline practice invoices, reporting twelve date corrections", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "intake-practice-"));
  const db = littleDBFromEnv({}, {});
  try {
    const report = await playPractice(db, { stateDir });
    assert.equal(report.offline, true);
    assert.equal(report.sessions, 40);
    assert.equal(report.turns, 40);
    assert.equal(report.thumbsDown, 12);
    assert.equal(report.thumbsUp, 28);
    assert.equal(report.outcomes, 40);
    assert.deepEqual(report.failed, Array.from({ length: 12 }, (_, i) => `practice-invoice-${String(i + 1).padStart(2, "0")}`));
  } finally {
    await db.shutdown();
    await rm(stateDir, { recursive: true, force: true });
  }
});
