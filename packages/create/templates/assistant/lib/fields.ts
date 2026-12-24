import { z } from "zod";
import { passwordLength } from "./auth.ts";
import { roles } from "./roles.ts";

/** What people type into the account forms, checked in one place. */
export const name = z.string().trim().min(1, "Write a name.").max(200, "This name is too long.");
export const email = z.string().trim().toLowerCase().pipe(z.email("This is not an email address."));
export const password = z.string().min(passwordLength, `A password has at least ${passwordLength} characters.`).max(128, "This password is too long.");
export const role = z.enum(roles, "Choose a role.");
/** LittleDB uses the team as a memory key, and a key cannot hold a slash. */
export const team = z.string().trim().min(1, "Write a team.").max(200, "This team name is too long.").regex(/^[^/\p{Cc}]*$/u, "A team name cannot have a slash in it.");
