import { createAssistant } from "../agents/data-assistant/agent";
import { createDB } from "./db";

export const db = createDB();
export const { harness } = createAssistant(db);
