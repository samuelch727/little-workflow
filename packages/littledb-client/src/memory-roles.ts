const roleName = /^[a-z0-9][a-z0-9._-]{0,62}$/u;

/** Preserve omission. Reject inherited roles, holes and bad names before signing or loading. */
export function parseMemoryRoles(options: { readonly roles?: unknown }): string[] | undefined | null {
  const value = options.roles;
  if (value === undefined) return undefined;
  if (!Object.hasOwn(options, "roles") || !Array.isArray(value)) return null;
  // Send a fresh array so an input toJSON cannot replace the validated names.
  const roles: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const role: unknown = value[i];
    if (!Object.hasOwn(value, i) || typeof role !== "string" || !roleName.test(role)) return null;
    roles.push(role);
  }
  return roles;
}
