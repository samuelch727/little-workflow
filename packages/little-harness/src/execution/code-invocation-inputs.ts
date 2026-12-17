import { randomBytes } from "node:crypto";
import type { CodeInvocationInputs } from "../reviewer-code-contract.js";

export function newCodeInvocationInputs(): CodeInvocationInputs {
  return Object.freeze({ clockMs: Date.now(), branchSeed: randomBytes(16).toString("hex") });
}

export function checkedCodeInvocationInputs(inputs: CodeInvocationInputs): CodeInvocationInputs {
  const { clockMs, branchSeed } = inputs;
  if (!Number.isSafeInteger(clockMs) || Math.abs(clockMs) > 8_640_000_000_000_000 ||
      typeof branchSeed !== "string" || !/^[a-f0-9]{32}$/.test(branchSeed)) {
    throw new Error("Invalid format 3 invocation inputs.");
  }
  return Object.freeze({ clockMs, branchSeed });
}
