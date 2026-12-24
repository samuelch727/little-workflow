import type { Metadata } from "next";
import { listPeople } from "@/lib/people";
import { adminPage } from "@/lib/session";
import { People } from "./people";

export const metadata: Metadata = { title: "People" };

export default async function PeoplePage() {
  const { id } = await adminPage();
  return <People people={listPeople()} me={id} />;
}
