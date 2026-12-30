import { checkInput, type UIDataRouteOptions } from "@little-ui/ai-sdk";
import type { Tool } from "ai";
import type { z } from "zod";
import type { Person } from "./people.ts";

/** What a source of data answers an interface, for the person who looks at it. */
export type Answer = NonNullable<UIDataRouteOptions<Person>["sources"]>[string];

/** Asks one of the assistant's own tools, so an interface and the assistant never disagree. */
export const askTool = <Input, Output>({ inputSchema, execute }: Tool<Input, Output>): Answer => async query =>
  execute!(await checkInput(inputSchema as z.ZodType<Input>, query), { toolCallId: "interface", messages: [], context: undefined as never });
