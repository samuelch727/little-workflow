/** What a person may do in this app. An admin also manages people. */
export const roles = ["admin", "member"] as const;
export type Role = (typeof roles)[number];

/** The team of the first account. An admin picks the team of everyone else. */
export const firstTeam = "Office";

/** What a person may do with the assistant's memory. The names are the ones in LittleDB's starter layers. */
export function memoryRoles(role: Role) {
  return role === "admin" ? ["executive"] : ["staff"];
}

/** Who can open a page besides the person who made it. Only that person can change it. */
export const sharings = ["me", "team", "all"] as const;
export type Sharing = (typeof sharings)[number];
