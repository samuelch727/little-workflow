import { join } from "node:path";
import { digest, hash } from "../harness-contract-v1/harness.js";
import type { DurableJsonStore } from "../local-host/durable-store.js";
import type { CodeInvocationInputs } from "../reviewer-code-contract.js";
import type { SnapshotDigest } from "../execution-snapshot.js";
import { checkedCodeInvocationInputs } from "./code-invocation-inputs.js";

export type ReviewerCodeInvocationBinding = Readonly<{
  invocationKey: SnapshotDigest;
  invocationFingerprint: SnapshotDigest;
}>;

export type ReviewerCodeOperationBinding = ReviewerCodeInvocationBinding & Readonly<{
  position: string;
  fingerprint: SnapshotDigest;
}>;

/** Trusted, atomic persistence for a format 3 invocation. The authority owns effect receipts and results. */
export type ReviewerCodeInvocationStore = {
  prepare(binding: ReviewerCodeInvocationBinding, proposed: CodeInvocationInputs): Promise<CodeInvocationInputs>;
  bindAuthority(binding: ReviewerCodeInvocationBinding, authorityHash: SnapshotDigest): Promise<void>;
  /** Durably reserve a slot before dispatch, or report whether it already has pinned evidence. */
  reserve(operation: ReviewerCodeOperationBinding, visited: ReadonlySet<string>): Promise<"reserved" | "existing" | "confirmed">;
  /** Pin validated settlement evidence without persisting its payload. */
  confirm(operation: ReviewerCodeOperationBinding, receiptHash: SnapshotDigest): Promise<void>;
  /** Verify the replay reached every recorded slot and close the transcript to new slots. */
  seal(binding: ReviewerCodeInvocationBinding, visited: ReadonlySet<string>): Promise<void>;
};

type Record = {
  fingerprint: SnapshotDigest;
  inputs: CodeInvocationInputs;
  inputsHash: SnapshotDigest;
  authorityHash?: SnapshotDigest;
  operations: { [position: string]: { fingerprint: SnapshotDigest; receiptHash?: SnapshotDigest } };
  sealed?: true;
};

/** SDK adapter for hosts with a durable JSON store and a shared lock namespace. */
export function createReviewerCodeInvocationStore(store: DurableJsonStore, rootDir: string): ReviewerCodeInvocationStore {
  async function access<T>(
    binding: ReviewerCodeInvocationBinding,
    change: (record: Record | undefined, save: (record: Record) => Promise<void>) => Promise<T>,
  ) {
    const key = hash(binding.invocationKey, "/code/invocation/key");
    const path = join(rootDir, "reviewer-code-invocations", key.slice(7) + ".json");
    return store.withLock({ kind: "reviewer-code-invocation", path }, async () => {
      const record = await store.readJson<Record>(path);
      if (record && (record.fingerprint !== binding.invocationFingerprint || digest(record.inputs) !== record.inputsHash))
        throw new Error("Code invocation binding changed.");
      return change(record, async value => {
        if (!store.writeJsonDurable) throw new Error("Durable code invocation storage is unavailable.");
        await store.writeJsonDurable(path, value);
      });
    });
  }
  function prepared(record: Record | undefined) {
    if (!record) throw new Error("Code invocation record is missing.");
    return record;
  }
  return {
    prepare(binding, proposed) {
      return access(binding, async (record, save) => {
        if (record) return checkedCodeInvocationInputs(record.inputs);
        const inputs = checkedCodeInvocationInputs(proposed);
        await save({ fingerprint: binding.invocationFingerprint, inputs, inputsHash: digest(inputs), operations: {} });
        return inputs;
      });
    },
    bindAuthority(binding, authorityHash) {
      return access(binding, async (stored, save) => {
        const record = prepared(stored);
        if (record.authorityHash === authorityHash) return;
        if (record.authorityHash !== undefined) throw new Error("Code invocation authority changed.");
        await save({ ...record, authorityHash });
      });
    },
    reserve(operation, visited) {
      return access(operation, async (stored, save) => {
        const record = prepared(stored);
        const { position, fingerprint } = operation;
        if (Object.hasOwn(record.operations, position)) {
          const slot = record.operations[position];
          if (slot?.fingerprint !== fingerprint) throw new Error("Code operation fingerprint changed.");
          return slot.receiptHash === undefined ? "existing" : "confirmed";
        }
        if (record.sealed || Object.keys(record.operations).some(previous => !visited.has(previous)))
          throw new Error("Code invocation has unvisited operations.");
        await save({ ...record, operations: { ...record.operations, [position]: { fingerprint } } });
        return "reserved";
      });
    },
    confirm(operation, receiptHash) {
      return access(operation, async (stored, save) => {
        const record = prepared(stored);
        const { position, fingerprint } = operation;
        const slot = record.operations[position];
        if (slot?.fingerprint !== fingerprint) throw new Error("Code operation reservation was lost.");
        if (slot.receiptHash === receiptHash) return;
        if (slot.receiptHash !== undefined) throw new Error("Code operation settlement changed.");
        await save({ ...record, operations: { ...record.operations, [position]: { fingerprint, receiptHash } } });
      });
    },
    seal(binding, visited) {
      return access(binding, async (stored, save) => {
        const record = prepared(stored);
        if (Object.entries(record.operations).some(([position, slot]) => !visited.has(position) || !slot.receiptHash))
          throw new Error("Code invocation has unvisited operations.");
        if (!record.sealed) await save({ ...record, sealed: true });
      });
    },
  };
}
