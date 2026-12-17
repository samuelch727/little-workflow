/** Workerd uses a host-provided filesystem for its World. */
export function sqliteEventStorage(): never {
  throw new Error("Workerd requires virtualWorld({ fs }) for workflow runs.");
}

export function closeSQLiteEventStoresForTest(): void {}
