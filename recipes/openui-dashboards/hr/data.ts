import { departments, locations } from "./contracts.ts";

/**
 * Pebble Bikes' staff records, all made up. They always end today, so "this year" has figures
 * whenever you run the example, and they come out the same on every run.
 */

export type Department = typeof departments[number];
export type Location = typeof locations[number];

// UTC calendar days make the records and all period arithmetic independent of time zones.
export const msPerDay = 86_400_000;
export const day = (year: number, month: number, date = 1) => Date.UTC(year, month - 1, date) / msPerDay;
const thisYear = new Date().getUTCFullYear();
const today = Math.floor(Date.now() / msPerDay);
export const firstYear = thisYear - 5;

type LeavingReason = "voluntary" | "other";
type Person = {
  id: string;
  department: Department;
  location: Location;
  joined: number;
  departure?: { day: number; reason: LeavingReason };
  leave: { day: number; days: number }[];
};

/** A repeatable stand-in for Math.random (mulberry32). */
let seed = 20;
function random() {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
}

const teams: Record<Department, { atStart: number; hiresPerYear: number; leavingPerYear: number }> = {
  Workshop: { atStart: 34, hiresPerYear: 8, leavingPerYear: 0.09 },
  Retail: { atStart: 40, hiresPerYear: 14, leavingPerYear: 0.2 },
  Sales: { atStart: 16, hiresPerYear: 5, leavingPerYear: 0.13 },
  "Head office": { atStart: 18, hiresPerYear: 3, leavingPerYear: 0.06 },
};
// Lunar New Year, summer and the end of the year are when people go away.
const leaveByMonth = [1.2, 2.1, 0.7, 1, 0.8, 0.9, 1.7, 1.8, 0.7, 1, 0.8, 1.5];

function person(id: number, department: Department, joined: number): Person {
  const place = random();
  const location = locations[place < 0.55 ? 0 : place < 0.85 ? 1 : 2];
  // Chance decides month by month whether they leave.
  let departure: Person["departure"];
  for (let at = joined + 60; at < day(thisYear + 1, 1) && !departure; at += 30) {
    if (random() < teams[department].leavingPerYear / 12) {
      departure = { day: at + Math.floor(random() * 28), reason: random() < 0.75 ? "voluntary" : "other" };
    }
  }
  // Some people hardly take a day off, which is what an HR partner wants to spot.
  const habit = department === "Workshop" ? 0.7 : 1;
  const leave = [];
  for (let month = 0; month < 72; month++) {
    const days = Math.round(leaveByMonth[month % 12]! * habit * random() * 2);
    const at = day(firstYear, month + 1, 1 + Math.floor(random() * 28));
    if (days && at >= joined && (!departure || at < departure.day)) leave.push({ day: at, days });
  }
  return { id: `PB-${id}`, department, location, joined, departure, leave };
}

export const people: Person[] = [];
for (const department of departments) {
  const { atStart, hiresPerYear } = teams[department];
  for (let i = 0; i < atStart; i++) {
    people.push(person(people.length + 1, department, day(firstYear, 1) - Math.floor(random() * 1500)));
  }
  for (let i = 0; i < hiresPerYear * 6; i++) {
    people.push(person(people.length + 1, department, day(firstYear, 1) + Math.floor(random() * 6 * 365)));
  }
}

export const roles: { role: string; department: Department; location: Location; opened: number; filled?: number }[] = [
  { role: "Bicycle mechanic", department: "Workshop", location: "Taipei", opened: today - 96 },
  { role: "Wheel builder", department: "Workshop", location: "Taichung", opened: today - 41 },
  { role: "Store associate", department: "Retail", location: "Taipei", opened: today - 23 },
  { role: "Store associate", department: "Retail", location: "Taichung", opened: today - 9 },
  { role: "Shop lead", department: "Retail", location: "Singapore", opened: today - 150, filled: today - 30 },
  { role: "Account coordinator", department: "Sales", location: "Singapore", opened: today - 58 },
  { role: "Finance assistant", department: "Head office", location: "Taipei", opened: today - 14 },
];
