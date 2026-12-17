// Matches the LittleDB memory environment contract.
export const MEMORY_ENVIRONMENT_PATTERN = "[a-z0-9][a-z0-9._-]{0,62}";

const memoryEnvironmentName = new RegExp(`^${MEMORY_ENVIRONMENT_PATTERN}$`);

export function isMemoryEnvironmentName(value: unknown): value is string {
  return typeof value === "string" && memoryEnvironmentName.test(value);
}
