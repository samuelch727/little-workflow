import type { Who } from "../agents/assistant/who.ts";
import type { Person } from "./people.ts";

/** What pages, their functions and the assistant learn about a person. Take it only from here, so none of them gets more. */
export const whoOf = ({ id, name, email, team, role }: Person): Who => ({ id, name, email, team, role });
