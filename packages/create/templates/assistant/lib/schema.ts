import type { UIMessage } from "ai";
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { Role, Sharing } from "./roles.ts";

// Every table of this app. After a change here, run `npm run db:generate`. It writes the change to
// `drizzle/`, and the app makes it in its database the next time it starts.

const moment = (name: string) => integer(name, { mode: "timestamp_ms" });
const times = {
  createdAt: moment("created_at").notNull().$defaultFn(() => new Date()),
  updatedAt: moment("updated_at").notNull().$defaultFn(() => new Date()).$onUpdate(() => new Date()),
};

// Better Auth reads and writes these four. A plugin in `auth.ts` can need more columns, and its documentation names them.

export const user = sqliteTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: integer("email_verified", { mode: "boolean" }).notNull().default(false),
  image: text("image"),
  role: text("role").$type<Role>().notNull(),
  team: text("team").notNull(),
  banned: integer("banned", { mode: "boolean" }).notNull().default(false),
  banReason: text("ban_reason"),
  banExpires: moment("ban_expires"),
  /** Unique, so the database itself refuses a second first account. */
  firstAccount: text("first_account").unique(),
  ...times,
});

export const session = sqliteTable("session", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  token: text("token").notNull().unique(),
  expiresAt: moment("expires_at").notNull(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  impersonatedBy: text("impersonated_by"),
  ...times,
}, table => [index("session_user").on(table.userId)]);

export const account = sqliteTable("account", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  password: text("password"),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: moment("access_token_expires_at"),
  refreshTokenExpiresAt: moment("refresh_token_expires_at"),
  scope: text("scope"),
  ...times,
}, table => [index("account_user").on(table.userId)]);

export const verification = sqliteTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: moment("expires_at").notNull(),
  ...times,
}, table => [index("verification_identifier").on(table.identifier)]);

// The app's own.

export const invitation = sqliteTable("invitation", {
  /** The secret in the link. */
  id: text("id").primaryKey(),
  email: text("email").notNull().unique(),
  role: text("role").$type<Role>().notNull(),
  team: text("team").notNull(),
  invitedBy: text("invited_by").notNull(),
  expiresAt: moment("expires_at").notNull(),
});

/** Which notes a team reads, when they are not its own. See `notesOf` in `people.ts`. */
export const teamNotes = sqliteTable("team_notes", {
  team: text("team").primaryKey(),
  notes: text("notes").notNull(),
});

/** How many main conversations a person has had, and the team notes they read since when. See `chatsOf` in `people.ts`. */
export const mainChat = sqliteTable("main_chat", {
  person: text("person").primaryKey().references(() => user.id, { onDelete: "cascade" }),
  number: integer("number").notNull(),
  notes: text("notes").notNull(),
  since: moment("since").notNull(),
});

/** How many turns of each conversation a person has read. */
export const seenChat = sqliteTable("seen_chat", {
  person: text("person").notNull().references(() => user.id, { onDelete: "cascade" }),
  chat: text("chat").notNull(),
  turns: integer("turns").notNull(),
}, table => [primaryKey({ columns: [table.person, table.chat] })]);

/** The triggers that stopped when a person was blocked. See `triggers.ts`. */
export const pausedTrigger = sqliteTable("paused_trigger", {
  person: text("person").notNull().references(() => user.id, { onDelete: "cascade" }),
  id: text("id").notNull(),
}, table => [primaryKey({ columns: [table.person, table.id] })]);

/** What the assistant was allowed to write on an order. It stays when the person who allowed it is removed. */
export const orderNote = sqliteTable("order_note", {
  id: integer("id").primaryKey(),
  order: text("order_id").notNull(),
  note: text("note").notNull(),
  person: text("person").notNull(),
  at: moment("at").notNull(),
});

/** An interface that somebody kept. What it shows is in its versions. See `pages.ts`. */
export const page = sqliteTable("page", {
  id: text("id").primaryKey(),
  owner: text("owner").notNull().references(() => user.id, { onDelete: "cascade" }),
  sharing: text("sharing").$type<Sharing>().notNull(),
}, table => [index("page_owner").on(table.owner)]);

/** Every version of a page, from 1. The newest one is the page. */
export const pageVersion = sqliteTable("page_version", {
  page: text("page").notNull().references(() => page.id, { onDelete: "cascade" }),
  version: integer("version").notNull(),
  title: text("title").notNull(),
  /** What the assistant wrote, and the data it gave with it. */
  source: text("source").notNull(),
  data: text("data", { mode: "json" }),
  at: moment("at").notNull(),
}, table => [primaryKey({ columns: [table.page, table.version] })]);

/** The assistant's turns that a person got an email about, so nobody gets the same one twice. */
export const mailedTurn = sqliteTable("mailed_turn", { id: text("id").primaryKey() });

// The conversations on this computer. A deployed assistant keeps its own in LittleDB.

export const localMessage = sqliteTable("local_message", {
  id: text("id").primaryKey(),
  session: text("session").notNull(),
  message: text("message", { mode: "json" }).$type<UIMessage>().notNull(),
  at: moment("at").notNull(),
}, table => [index("local_message_session").on(table.session, table.at)]);

/** What a person called a topic. Without a row it has its first message as its name. */
export const localName = sqliteTable("local_name", {
  session: text("session").primaryKey(),
  name: text("name").notNull(),
});

/** What the page answered to a tool call, until the assistant has read it. */
export const localAnswer = sqliteTable("local_answer", {
  toolCall: text("tool_call").primaryKey(),
  output: text("output", { mode: "json" }),
});
