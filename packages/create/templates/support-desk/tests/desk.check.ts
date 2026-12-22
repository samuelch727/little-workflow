import assert from "node:assert/strict";
import test from "node:test";
import { generateHarness, safeToolGate, virtualHost } from "@little-stack/harness";
import { managed } from "../agents/desk/agent.ts";
import { readDeskState, type DeskContext } from "../agents/desk/state.ts";
import { createDemoDesk, tools } from "../world/demo.ts";

test("every tool uses the chat state and logs successful and rejected calls", async () => {
  const host = virtualHost<DeskContext>();
  const first = await host.sessions.getOrCreate({ id: "first" });
  const second = await host.sessions.getOrCreate({ id: "second" });
  const options = { session: first, files: first.files, extraBody: { params: { customerId: "demo-tess" } } };
  const execute = async (name: keyof typeof tools, input: Record<string, unknown>, opts: unknown = options) => {
    const run = tools[name].execute as unknown as (input: Record<string, unknown>, options: unknown) => Promise<Record<string, unknown>>;
    return run(input, opts);
  };
  assert.match(String((await execute("list_orders", {}, { ...options, extraBody: {} })).error), /sign in/);
  assert.deepEqual((await execute("list_orders", {})).orders && (await readDeskState(first.files)).orders.map(order => order.id), ["PB-3003"]);
  assert.equal((await execute("lookup_order", { orderId: "PB-3001" })).error, "Order not found.");
  assert.equal((await execute("lookup_order", { orderId: "PB-3003" })).asOf, "2026-08-01");
  assert.equal((await execute("update_address", { orderId: "PB-3003", address: "1 Example Way" })).action, "update_address");
  assert.equal((await execute("refund_order", { orderId: "PB-3003", amount: 70 })).action, "refund");
  assert.equal((await execute("exchange_item", { orderId: "PB-3003" })).action, "exchange");
  assert.equal((await execute("hand_over", { orderId: "PB-3003", reason: "other" })).action, "hand_over");
  assert.match(String((await execute("read_policy", {})).policy), /30 days of delivery/);
  const wrongCustomer = { ...options, extraBody: { params: { customerId: "demo-ada" } } };
  assert.match(String((await execute("lookup_order", { orderId: "PB-3001" }, wrongCustomer)).error), /sign in/);
  const state = await readDeskState(first.files);
  assert.deepEqual(state.actions.map(({ tool, ok }) => [tool, ok]), [
    ["list_orders", false], ["list_orders", true], ["lookup_order", false], ["lookup_order", true],
    ["update_address", true], ["refund_order", true], ["exchange_item", true],
    ["hand_over", true], ["read_policy", true], ["lookup_order", false],
  ]);
  assert.equal(state.orders[0]?.address, "1 Example Way");
  assert.equal(state.orders[0]?.refunded, true);
  assert.equal(state.orders[0]?.exchanged, true);
  await execute("lookup_order", { orderId: "PB-3003" }, { ...options, session: second, files: second.files });
  const otherState = await readDeskState(second.files);
  assert.equal(otherState.orders[0]?.refunded, undefined);
  assert.equal(otherState.orders[0]?.address, undefined);
  assert.equal(otherState.actions.length, 1);
});

test("the keyless desk traces a refund decision in safe mode without carrying out the refund", async () => {
  const harness = createDemoDesk();
  const prompt = "Please refund the light in order PB-3001.";
  const params = { customerId: "demo-ada" };
  const original = await generateHarness({ harness, session: "bootstrap", prompt, extraBody: { params } });
  assert.equal(original.status, "completed");
  assert.match(original.text, /outside the 30-day refund window/);
  const calls: unknown[] = [];
  const fixed = await generateHarness({
    harness, session: "candidate", prompt,
    extraBody: { params, littledb: { content: {
      instructions: managed.bootstrap.instructions.replace("30 days of the order date", "30 days of delivery"),
    } } },
    toolGate: safeToolGate({ onStub: call => { calls.push(call.input); } }),
  });
  assert.equal(fixed.status, "completed");
  assert.deepEqual(calls, [{ orderId: "PB-3001", amount: 55 }]);
  assert.equal((await readDeskState(fixed.session.files)).orders[0]?.refunded, undefined);
});
