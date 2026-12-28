import { expect, it } from "vitest";
import { caseMessages } from "./index.js";

it("reads a question and a chat in every form a test case has", () => {
  const question = [{ role: "user", content: "要付運費嗎？" }];
  for (const input of ["要付運費嗎？", { text: "要付運費嗎？" }, { message: "要付運費嗎？", context: { page: "/orders" } }, { message: [{ type: "file", url: "x" }, { type: "text", text: "要付運費嗎？" }] }]) {
    expect(caseMessages(input)).toEqual(question);
  }
  const earlier = [{ role: "user", content: "可以退嗎？" }, { role: "assistant", content: "可以，七天內。" }];
  expect(caseMessages({ messages: [{ role: "user", text: "可以退嗎？" }, { role: "assistant", text: "可以，七天內。" }, { role: "user", text: "要付運費嗎？" }] })).toEqual([...earlier, ...question]);
  expect(caseMessages({ messages: [...earlier, ...question] })).toEqual([...earlier, ...question]);
});

it("refuses a case with nothing to answer", () => {
  for (const input of [null, "", {}, { messages: [] }, { messages: [{ role: "user", text: "Hi" }, { role: "assistant", text: "Hello" }] }, { messages: [{ role: "system", text: "Hi" }] }]) {
    expect(() => caseMessages(input)).toThrow(TypeError);
  }
});
