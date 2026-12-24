import type { ModelMessage, PrepareStepFunction } from "ai";
import { describe, expect, it } from "vitest";
import { inboxPrepareStep, type HarnessInbox } from "./inbox.js";

const user = (content: string): ModelMessage => ({ role: "user", content });

function setupInbox(inbox: HarnessInbox) {
  const wrapped = inboxPrepareStep<PrepareStepFunction<{}>>(() => undefined, inbox);
  const step = async (stepNumber: number, messages: ModelMessage[]) => {
    const result = await wrapped.prepareStep({ stepNumber, messages } as Parameters<typeof wrapped.prepareStep>[0]);
    return result?.messages ?? messages;
  };
  return { ...wrapped, step };
}

describe("inboxPrepareStep", () => {
  it("adds only new arrivals to carried messages and reconstructs their positions in history", async () => {
    const queue: string[] = [];
    const { step, withArrived } = setupInbox({ take: () => queue.splice(0) });

    const first = await step(0, [user("a")]);
    expect(first).toEqual([user("a")]);
    queue.push("b", " ", "c");
    const second = await step(1, [...first, user("tool")]);
    expect(second).toEqual(["a", "tool", "b", "c"].map(user));
    queue.push("d");
    const third = await step(2, [...second, user("reply")]);
    expect(third).toEqual(["a", "tool", "b", "c", "reply", "d"].map(user));
    const fourthInput = [...third, user("more")];
    expect(await step(3, fourthInput)).toBe(fourthInput);
    expect(withArrived(["a", "tool", "reply", "more"].map(user))).toEqual([
      "a", "tool", "b", "c", "reply", "d", "more",
    ].map(user));
  });

  it("restores arrivals on the first step and deduplicates cumulative takes by ID", async () => {
    const restored = [
      { messageId: "1", text: "same text", at: 1 },
      { messageId: "2", text: "same text", at: 1 },
    ];
    const claims = [...restored, { messageId: "3", text: "new first-step arrival", at: 1 }];
    const { step, restore, withArrived } = setupInbox({ replay: () => restored, take: () => claims });
    await restore({ stepNumber: 0, at: 1 });
    expect(withArrived(["a", "suffix"].map(user))).toEqual(["a", "same text", "same text", "suffix"].map(user));

    const first = await step(0, [user("a")]);
    expect(first).toEqual(["a", "same text", "same text", "new first-step arrival"].map(user));
    claims.push({ messageId: "4", text: "later arrival", at: 5 });
    const second = await step(1, [...first, user("reply")]);
    expect(second).toEqual([...first, user("reply"), user("later arrival")]);
    expect(await step(2, second)).toBe(second);
  });

  it("reconstructs persisted positions that already count earlier arrivals", async () => {
    const { restore, withArrived } = setupInbox({
      take: () => [],
      replay: () => [
        { messageId: "1", text: "b", at: 2 },
        { messageId: "2", text: "c", at: 2 },
        { messageId: "3", text: "d", at: 5 },
      ],
    });
    await restore({ stepNumber: 0, at: 4 });
    expect(withArrived(["a", "tool", "reply", "more"].map(user))).toEqual([
      "a", "tool", "b", "c", "reply", "d", "more",
    ].map(user));
  });

  it("changes nothing without an inbox", async () => {
    const original = async () => ({ activeTools: ["x"] });
    const { prepareStep, withArrived } = inboxPrepareStep(original as never, undefined);
    expect(prepareStep).toBe(original);
    expect(withArrived([user("a")])).toEqual([user("a")]);
  });
});
