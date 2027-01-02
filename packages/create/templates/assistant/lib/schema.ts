import type { UIMessage } from "ai";
import { blob, index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { Input, Places, SignIn } from "../agents/assistant/built-apps.ts";
import type { FunctionDraft, Schedule } from "../agents/assistant/functions.ts";
import type { Shortcut } from "../agents/assistant/inputs.ts";
import type { PageIcon } from "./page-icons.ts";
import type { InPostgres } from "./postgres.ts";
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
  /** An admin lets them build apps. An admin always can. See `built-apps/apps.ts`. */
  builds: integer("builds", { mode: "boolean" }).notNull().default(false),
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
  /** Which mark it has, from `lib/stones.ts`. */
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

/** A database for what people enter in pages. What is in it is in a file of its own, or in a Postgres of yours. See `databases.ts`. */
export const pageStore = sqliteTable("page_store", {
  id: text("id").primaryKey(),
  /** Whose assistant made it. One that others have too stays when this person is removed, and is the admins' then. */
  owner: text("owner").references(() => user.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  /** The whole company can read it. Otherwise only its owner, and who stands in `share`. */
  everyone: integer("everyone", { mode: "boolean" }).notNull().default(false),
  /** Whoever can read it can also change it. */
  open: integer("open", { mode: "boolean" }).notNull().default(false),
  /** How the app gets into it, when it is in a Postgres and not in a file. It has a password, so it stays on the server. */
  postgres: text("postgres", { mode: "json" }).$type<InPostgres>(),
  /** When something was written there last, for one in a Postgres. A file knows that by itself. */
  changedAt: moment("changed_at"),
  /** A page was saved with it once. Before that, only a conversation has it. */
  paged: integer("paged", { mode: "boolean" }).notNull().default(false),
}, table => [uniqueIndex("page_store_name").on(table.owner, table.name)]);

/** A photo or another file that somebody put into a form of a page. It belongs to that page, and no list of the app has it. See `page-files.ts`. */
export const pageFile = sqliteTable("page_file", {
  /** The browser picks it before it sends the file, so a form can name the file at once. */
  id: text("id").primaryKey(),
  page: text("page").references(() => page.id, { onDelete: "set null" }),
  /** The database that names it. Empty until the form is sent. */
  store: text("store").references(() => pageStore.id, { onDelete: "cascade" }),
  person: text("person").references(() => user.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  type: text("type").notNull(),
  size: integer("size").notNull(),
  /** What `file-store.ts` calls it. */
  file: text("file").notNull(),
  at: moment("at").notNull(),
  /** Since when nothing names it any more, or its page is gone. */
  lostAt: moment("lost_at"),
}, table => [index("page_file_page").on(table.page), index("page_file_store").on(table.store)]);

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
  /** Examples of what a page sends to its `save`, when it has one. */
  saves: text("saves", { mode: "json" }).$type<FunctionDraft["saves"]>(),
  /** Which input comes to its `receive`, when it has one. */
  receives: text("receives", { mode: "json" }).$type<FunctionDraft["receives"]>(),
  /** Of the person it was written for. Its days and hours are in this one. */
  timeZone: text("time_zone"),
});

/** Something outside that sends to a person's page, such as a shortcut on their phone. It can be there before any page is, so the first that comes shows what it looks like. See `arrivals.ts`. */
export const dataInput = sqliteTable("data_input", {
  id: text("id").primaryKey(),
  person: text("person").notNull().references(() => user.id, { onDelete: "cascade" }),
  /** What comes, and what sends it, such as "Payments" from "Apple Pay". */
  name: text("name").notNull(),
  from: text("from").notNull(),
  /** What the person does over there, in the assistant's words. */
  steps: text("steps", { mode: "json" }).$type<string[]>().notNull(),
  /** The one that comes with the app and that the person adds to their iPhone. */
  shortcut: text("shortcut").$type<Shortcut>(),
  /** The hash of the key in its address, and the key itself, sealed, for its person to copy again. Whoever has it can add, and read nothing. Null once it is switched off. */
  key: text("key"),
  sealed: text("sealed"),
  createdAt: moment("created_at").notNull(),
}, table => [uniqueIndex("data_input_key").on(table.key)]);

/** What came in, as it was sent. */
export const arrival = sqliteTable("arrival", {
  input: text("input").notNull().references(() => dataInput.id, { onDelete: "cascade" }),
  /** The hash of what was sent. A phone that got no answer sends the same once more. */
  sent: text("sent").notNull(),
  at: moment("at").notNull(),
  what: text("what", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
  /** A page has it. Until then it waits. */
  taken: integer("taken", { mode: "boolean" }).notNull().default(false),
  /** The function that couldn't read it, and why. The next one tries it again. */
  refusedBy: text("refused_by"),
  problem: text("problem"),
}, table => [primaryKey({ columns: [table.input, table.sent] })]);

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
  /** When it was told something last. At first, when it was switched on. */
  saidAt: moment("said_at").notNull(),
  /** What each function of the page said there last and when, and whether that is over. */
  told: text("told", { mode: "json" }).$type<Record<string, { said: string; at: number; over: boolean }>>().notNull().default({}),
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

/** Who can open a page, a document or a database besides its owner: one person or one team in each row. See `page-access.ts`. */
export const share = sqliteTable("share", {
  id: integer("id").primaryKey(),
  page: text("page").references(() => page.id, { onDelete: "cascade" }),
  document: text("document").references(() => document.id, { onDelete: "cascade" }),
  store: text("store").references(() => pageStore.id, { onDelete: "cascade" }),
  person: text("person").references(() => user.id, { onDelete: "cascade" }),
  /** Whoever is in it now, and whoever joins it later. */
  team: text("team"),
}, table => [index("share_page").on(table.page), index("share_document").on(table.document), index("share_store").on(table.store)]);

// Apps that people here built, by describing an API or an MCP server in a chat. See `built-apps/apps.ts`.

export const builtApp = sqliteTable("built_app", {
  /** A short name such as `depot`. The assistant calls it by this. */
  id: text("id").primaryKey(),
  /** Who built it. Admins look after one whose owner was removed. */
  owner: text("owner").references(() => user.id, { onDelete: "set null" }),
  kind: text("kind").$type<"api" | "mcp">().notNull(),
  title: text("title").notNull(),
  url: text("url").notNull(),
  /** Who uses it for what here, in one line. The assistant has it in every conversation of whoever has the app. */
  about: text("about").notNull().default(""),
  /** How to use it. The assistant reads this when it looks for a call. */
  note: text("note").notNull().default(""),
  /** How people sign in, and how the assistant wants that to be. A person has to say yes to it. Neither has a secret in it. */
  signIn: text("sign_in", { mode: "json" }).$type<SignIn>(),
  wanted: text("wanted", { mode: "json" }).$type<SignIn>(),
  /** The app's own key, sealed. */
  secret: text("secret"),
  /** Who has it. Nobody but its owner while it is a draft. */
  sharing: text("sharing").$type<Sharing>(),
  team: text("team"),
  /** This app's own address when it was built, where the other side sends people back to. */
  site: text("site").notNull(),
  createdAt: moment("created_at").notNull().$defaultFn(() => new Date()),
}, table => [index("built_app_owner").on(table.owner)]);

/** Everything that a built app can do. The assistant uses only what is `on`. */
export const builtCall = sqliteTable("built_call", {
  app: text("app").notNull().references(() => builtApp.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  title: text("title").notNull(),
  about: text("about").notNull().default(""),
  method: text("method").notNull(),
  /** Under the app's address. A call of an MCP server has none. */
  path: text("path").notNull(),
  input: text("input", { mode: "json" }).$type<Input>().notNull(),
  /** Where each part of the input goes. */
  places: text("places", { mode: "json" }).$type<Places>().notNull(),
  /** Only with a person's yes. */
  asks: integer("asks", { mode: "boolean" }).notNull(),
  /** It also goes out while nobody is here, in a watch or a workflow. What only reads does, and the rest once a person says so. */
  alone: integer("alone", { mode: "boolean" }).notNull().default(false),
  on: integer("on", { mode: "boolean" }).notNull().default(false),
  /** It stood in the description of the API, so it goes when it is not there any more. */
  found: integer("found", { mode: "boolean" }).notNull(),
  /** In the order of the description. */
  place: integer("place").notNull(),
}, table => [primaryKey({ columns: [table.app, table.name] })]);

/** A person's sign-in to a built app. What the app gave them is sealed. */
export const builtSignIn = sqliteTable("built_sign_in", {
  app: text("app").notNull().references(() => builtApp.id, { onDelete: "cascade" }),
  person: text("person").notNull().references(() => user.id, { onDelete: "cascade" }),
  sealed: text("sealed").notNull(),
  until: moment("until"),
  /** The app didn't take it any more, and it couldn't be renewed. */
  over: integer("over", { mode: "boolean" }).notNull().default(false),
  at: moment("at").notNull(),
}, table => [primaryKey({ columns: [table.app, table.person] })]);

/** A person who is on the sign-in page of a built app now. */
export const begunSignIn = sqliteTable("begun_sign_in", {
  /** The hash of what stands in the address they come back to. */
  state: text("state").primaryKey(),
  app: text("app").notNull().references(() => builtApp.id, { onDelete: "cascade" }),
  person: text("person").notNull().references(() => user.id, { onDelete: "cascade" }),
  /** Sealed: what only this app knows of it, and what the sign-in page sent, until the person is back. */
  sealed: text("sealed").notNull(),
  at: moment("at").notNull(),
});

/** What was asked of a built app. `asked` and `answer` are kept only of its owner's own calls. */
export const builtLog = sqliteTable("built_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  app: text("app").notNull().references(() => builtApp.id, { onDelete: "cascade" }),
  person: text("person").references(() => user.id, { onDelete: "set null" }),
  at: moment("at").notNull(),
  what: text("what").notNull(),
  /** The HTTP status, when there was an answer. */
  status: integer("status"),
  ms: integer("ms"),
  problem: text("problem"),
  asked: text("asked"),
  answer: text("answer"),
}, table => [index("built_log_app").on(table.app, table.id)]);

/** An address inside the company's network that somebody wants to build an app with. Only an admin allows one. */
export const insideAddress = sqliteTable("inside_address", {
  host: text("host").primaryKey(),
  wantedBy: text("wanted_by").references(() => user.id, { onDelete: "set null" }),
  allowed: integer("allowed", { mode: "boolean" }).notNull(),
  at: moment("at").notNull(),
});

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
