import type { UIMessage } from "ai";
import { blob, index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { FunctionDraft, Schedule } from "../agents/assistant/functions.ts";
import type { PageIcon } from "./page-icons.ts";
import type { Role } from "./roles.ts";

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

/** An assistant that several people share. `assistants.ts` says who has it and what each of them may do. */
export const sharedAssistant = sqliteTable("shared_assistant", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** What it helps with, in the words of the person who made it. The assistant reads this too. */
  does: text("does").notNull(),
  /** Which mark it has, from `stones` in `components/assistant-mark.tsx`. */
  stone: integer("stone").notNull(),
  owner: text("owner").references(() => user.id, { onDelete: "set null" }),
  /** The team whose people all have it. Without one, its people are in `assistantPerson`. */
  team: text("team"),
  createdAt: moment("created_at").notNull().$defaultFn(() => new Date()),
});

export const assistantPerson = sqliteTable("assistant_person", {
  assistant: text("assistant").notNull().references(() => sharedAssistant.id, { onDelete: "cascade" }),
  person: text("person").notNull().references(() => user.id, { onDelete: "cascade" }),
}, table => [primaryKey({ columns: [table.assistant, table.person] })]);

/** The only people who can update a shared memory, by the name of its notes. Everyone who reads it can when it has none here. See `memory-writers.ts`. */
export const memoryWriter = sqliteTable("memory_writer", {
  memory: text("memory").notNull(),
  person: text("person").notNull().references(() => user.id, { onDelete: "cascade" }),
}, table => [primaryKey({ columns: [table.memory, table.person] })]);

/** The conversation a person has with each assistant, and the shared notes it reads since when. See `talkWith` in `chats.ts`. */
export const talk = sqliteTable("talk", {
  person: text("person").notNull().references(() => user.id, { onDelete: "cascade" }),
  /** A shared assistant, or `own`. */
  assistant: text("assistant").notNull(),
  chat: text("chat").notNull(),
  notes: text("notes").notNull(),
  since: moment("since").notNull(),
  /** When the person last saw what this assistant learned from the others. */
  looked: moment("looked"),
}, table => [primaryKey({ columns: [table.person, table.assistant] })]);

/** How many turns of each conversation a person has read. */
export const seenChat = sqliteTable("seen_chat", {
  person: text("person").notNull().references(() => user.id, { onDelete: "cascade" }),
  chat: text("chat").notNull(),
  turns: integer("turns").notNull(),
}, table => [primaryKey({ columns: [table.person, table.chat] })]);

/** A chat of several people, with the assistants they can ask there. This app keeps what they write. See `groups.ts`. */
export const groupChat = sqliteTable("group_chat", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  owner: text("owner").references(() => user.id, { onDelete: "set null" }),
  createdAt: moment("created_at").notNull().$defaultFn(() => new Date()),
});

export const groupPerson = sqliteTable("group_person", {
  group: text("group_id").notNull().references(() => groupChat.id, { onDelete: "cascade" }),
  person: text("person").notNull().references(() => user.id, { onDelete: "cascade" }),
  /** The last message they have read. */
  seen: integer("seen").notNull().default(0),
  addedAt: moment("added_at").notNull(),
}, table => [primaryKey({ columns: [table.group, table.person] })]);

/** An assistant in a group chat, with its own conversation about it. See `lineTo` in `group-answers.ts`. */
export const groupAssistant = sqliteTable("group_assistant", {
  group: text("group_id").notNull().references(() => groupChat.id, { onDelete: "cascade" }),
  assistant: text("assistant").notNull().references(() => sharedAssistant.id, { onDelete: "cascade" }),
  chat: text("chat").notNull(),
  /** The shared notes that its conversation reads. */
  notes: text("notes").notNull(),
  /** The last message of the group that it was told about. */
  told: integer("told").notNull().default(0),
}, table => [primaryKey({ columns: [table.group, table.assistant] })]);

export const groupMessage = sqliteTable("group_message", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  group: text("group_id").notNull().references(() => groupChat.id, { onDelete: "cascade" }),
  /** Who wrote it, or who asked the assistant. What a person wrote stays for the others when they are removed. */
  person: text("person").references(() => user.id, { onDelete: "set null" }),
  /** The assistant whose answer it is. */
  assistant: text("assistant").references(() => sharedAssistant.id, { onDelete: "set null" }),
  /** How the answer of an assistant is going. What a person wrote has none. */
  state: text("state").$type<"answering" | "done" | "stopped" | "failed">(),
  text: text("text").notNull(),
  /** Everything in an assistant's answer: its words, and what it did for them. */
  parts: text("parts", { mode: "json" }).$type<UIMessage["parts"]>(),
  /** The trace LittleDB has of an assistant's answer. */
  trace: text("trace"),
  /** The message it replies to, or the question it answers. */
  replyTo: integer("reply_to"),
  at: moment("at").notNull(),
}, table => [index("group_message_group").on(table.group, table.id)]);

/** The triggers that stopped when a person was blocked. See `triggers.ts`. */
export const pausedTrigger = sqliteTable("paused_trigger", {
  person: text("person").notNull().references(() => user.id, { onDelete: "cascade" }),
  id: text("id").notNull(),
}, table => [primaryKey({ columns: [table.person, table.id] })]);

/** What people allowed the assistant to write, with which tool. It stays when the person who allowed it is removed. See `allow.ts`. */
export const allowed = sqliteTable("allowed", {
  id: integer("id").primaryKey(),
  tool: text("tool").notNull(),
  what: text("what", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
  person: text("person").notNull(),
  at: moment("at").notNull(),
});

/** An interface that somebody kept. What it shows is in its versions. See `pages.ts`. */
export const page = sqliteTable("page", {
  id: text("id").primaryKey(),
  owner: text("owner").notNull().references(() => user.id, { onDelete: "cascade" }),
  /** The whole company can open it. Otherwise only its owner, and who stands in `share`. */
  everyone: integer("everyone", { mode: "boolean" }).notNull().default(false),
  /** Its owner stopped what its functions do by themselves. */
  paused: integer("paused", { mode: "boolean" }).notNull().default(false),
  /** What it has on a Home Screen, when its owner picked something. See `page-icons.ts`. */
  icon: text("icon").$type<PageIcon>(),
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

/** A database for the functions of one person's assistant. What is in it is in a file of its own. See `stores.ts`. */
export const pageStore = sqliteTable("page_store", {
  id: text("id").primaryKey(),
  owner: text("owner").references(() => user.id, { onDelete: "set null" }),
  /** What the assistant calls it. */
  name: text("name").notNull(),
}, table => [uniqueIndex("page_store_name").on(table.owner, table.name)]);

/** A function that the assistant wrote for its pages. It never changes: a new version is a new one, so an earlier version of a page goes on working. See `functions.ts`. */
export const pageFunction = sqliteTable("page_function", {
  id: text("id").primaryKey(),
  /** Whose assistant wrote it. It outlives them in a page that somebody else made from theirs. */
  owner: text("owner").references(() => user.id, { onDelete: "set null" }),
  title: text("title").notNull(),
  code: text("code").notNull(),
  /** What it was tried with. It runs with this while no page is open. */
  input: text("input").notNull(),
  perPerson: integer("per_person", { mode: "boolean" }).notNull(),
  wakes: text("wakes", { mode: "json" }).$type<FunctionDraft["wakes"]>(),
  notifies: text("notifies", { mode: "json" }).$type<FunctionDraft["notifies"]>(),
  store: text("store").references(() => pageStore.id, { onDelete: "set null" }),
  schedule: text("schedule", { mode: "json" }).$type<Schedule>(),
  /** Of the person it was written for. Its days and hours are in this one. */
  timeZone: text("time_zone"),
});

/** The last answer of a function to each input. It gets that back when it runs again. */
export const functionAnswer = sqliteTable("function_answer", {
  function: text("function_id").notNull().references(() => pageFunction.id, { onDelete: "cascade" }),
  input: text("input").notNull(),
  /** Whom it ran for, or nobody when everyone gets the same. */
  person: text("person").notNull(),
  answer: text("answer", { mode: "json" }),
  /** When it answered. */
  at: moment("at"),
  /** When it ran last, and what went wrong then. */
  ranAt: moment("ran_at").notNull(),
  error: text("error"),
  /** When its schedule ran it last, and what it wanted to wake somebody for or to tell people then. */
  plannedAt: moment("planned_at"),
  wake: text("wake", { mode: "json" }),
  notify: text("notify"),
}, table => [primaryKey({ columns: [table.function, table.input, table.person] })]);

/** Whether a page may wake a person's assistant. See `waking.ts`. */
export const pageWake = sqliteTable("page_wake", {
  person: text("person").notNull().references(() => user.id, { onDelete: "cascade" }),
  page: text("page").notNull().references(() => page.id, { onDelete: "cascade" }),
  on: integer("on", { mode: "boolean" }).notNull(),
  /** For the times that the assistant writes. */
  timeZone: text("time_zone"),
  /** What is wrong now was told already. */
  told: integer("told", { mode: "boolean" }).notNull().default(false),
  wokeAt: moment("woke_at"),
}, table => [primaryKey({ columns: [table.person, table.page] })]);

/** A device that gets the notifications of one page, for the person who allowed that there. See `notices.ts`. */
export const pageDevice = sqliteTable("page_device", {
  /** Where the browser is told something. It is another one for each page and device. */
  endpoint: text("endpoint").primaryKey(),
  person: text("person").notNull().references(() => user.id, { onDelete: "cascade" }),
  page: text("page").notNull().references(() => page.id, { onDelete: "cascade" }),
  /** The sign-in on that device. When the person signs out there, the device goes too. */
  session: text("session").notNull(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  /** The app's address there, such as https://assistant.example.com. */
  site: text("site").notNull(),
  /** What it was told last, and whether that is over. */
  said: text("said"),
  saidAt: moment("said_at").notNull(),
  over: integer("over", { mode: "boolean" }).notNull().default(false),
}, table => [index("page_device_page").on(table.page), index("page_device_session").on(table.session)]);

/** A file that people and the assistant work on: Word, Excel, PowerPoint, PDF or a picture. What is in it is in its versions. See `documents.ts`. */
export const document = sqliteTable("document", {
  id: text("id").primaryKey(),
  owner: text("owner").notNull().references(() => user.id, { onDelete: "cascade" }),
  /** With its ending, which says what it is. */
  name: text("name").notNull(),
  /** The whole company can open it. Otherwise only its owner, and who stands in `share`. */
  everyone: integer("everyone", { mode: "boolean" }).notNull().default(false),
  /** Whoever can open it can also change it. */
  open: integer("open", { mode: "boolean" }).notNull().default(false),
  /** What it says, to find it by. */
  words: text("words").notNull().default(""),
  /** How many pieces of it are there, while the assistant still writes it. */
  written: integer("written"),
  createdAt: moment("created_at").notNull(),
}, table => [index("document_owner").on(table.owner)]);

/** The versions of a document that are kept. The newest one is the document. Their numbers go up with each save, and have gaps. */
export const documentVersion = sqliteTable("document_version", {
  document: text("document").notNull().references(() => document.id, { onDelete: "cascade" }),
  version: integer("version").notNull(),
  /** What `file-store.ts` calls the file, and how many bytes it has. */
  file: text("file").notNull(),
  size: integer("size").notNull(),
  /** Who saved it. `assistant` when the assistant did it for them. */
  person: text("person").references(() => user.id, { onDelete: "set null" }),
  assistant: integer("assistant", { mode: "boolean" }).notNull(),
  /** When this person began to work on it. What they save soon after takes the place of what they saved before. */
  begun: moment("begun").notNull(),
  at: moment("at").notNull(),
}, table => [primaryKey({ columns: [table.document, table.version] })]);

/** The pictures in a markdown document, which only names them. In the other kinds they are in the file itself. */
export const documentPicture = sqliteTable("document_picture", {
  id: text("id").primaryKey(),
  document: text("document").notNull().references(() => document.id, { onDelete: "cascade" }),
  file: text("file").notNull(),
  mediaType: text("media_type").notNull(),
  createdAt: moment("created_at").notNull(),
}, table => [index("document_picture_document").on(table.document)]);

/** Who can open a page or a document besides its owner: one person or one team in each row. See `page-access.ts`. */
export const share = sqliteTable("share", {
  id: integer("id").primaryKey(),
  page: text("page").references(() => page.id, { onDelete: "cascade" }),
  document: text("document").references(() => document.id, { onDelete: "cascade" }),
  person: text("person").references(() => user.id, { onDelete: "cascade" }),
  /** Whoever is in it now, and whoever joins it later. */
  team: text("team"),
}, table => [index("share_page").on(table.page), index("share_document").on(table.document)]);

/** The assistant's turns that a person got an email about, so nobody gets the same one twice. */
export const mailedTurn = sqliteTable("mailed_turn", { id: text("id").primaryKey() });

// The conversations on this computer. A deployed assistant keeps its own in LittleDB.

export const localMessage = sqliteTable("local_message", {
  id: text("id").primaryKey(),
  session: text("session").notNull(),
  message: text("message", { mode: "json" }).$type<UIMessage>().notNull(),
  at: moment("at").notNull(),
}, table => [index("local_message_session").on(table.session, table.at)]);

/** The files that people gave the assistant on this computer. `hash` is the name of a file in the message that has it. */
export const localFile = sqliteTable("local_file", {
  session: text("session").notNull(),
  hash: text("hash").notNull(),
  mediaType: text("media_type").notNull(),
  data: blob("data", { mode: "buffer" }).notNull(),
}, table => [primaryKey({ columns: [table.session, table.hash] })]);

/** What the assistant called a helper. Another conversation has its first message as its name. */
export const localName = sqliteTable("local_name", {
  session: text("session").primaryKey(),
  name: text("name").notNull(),
});

/** What the page answered to a tool call, until the assistant has read it. */
export const localAnswer = sqliteTable("local_answer", {
  toolCall: text("tool_call").primaryKey(),
  output: text("output", { mode: "json" }),
});

/** Who had the assistant write each shared note. LittleDB keeps this for a deployed one. */
export const localNote = sqliteTable("local_note", {
  notes: text("notes").notNull(),
  file: text("file").notNull(),
  person: text("person").notNull(),
}, table => [primaryKey({ columns: [table.notes, table.file] })]);
