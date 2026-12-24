import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { personFrom } from "./people.ts";

/** Who is signed in, for a page. Asked once for each request. */
export const signedInPerson = cache(async () => personFrom(await headers()));

/** Every page inside the app starts with this, or with `adminPage`. A layout alone is not enough: it does not run again when a person moves between pages. */
export async function memberPage() {
  return await signedInPerson() ?? redirect("/sign-in");
}

export async function adminPage() {
  const person = await memberPage();
  return person.role === "admin" ? person : redirect("/");
}
