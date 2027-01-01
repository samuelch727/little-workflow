// What the stand-in model writes when somebody asks it for a document. A real model writes its own.

export const offer = {
  name: "Offer for Mori Cycles",
  word: {
    markdown: `# Offer for Mori Cycles

Thank you for your visit last week. This is our offer for twelve City 2 bikes for your shop in Lyon, with everything we spoke about.

## What you get

| Bike | Number | Each | Together |
| --- | ---: | ---: | ---: |
| City 2, green | 8 | €780 | €6,240 |
| City 2, black | 4 | €780 | €3,120 |

The price has the lights, the lock and the delivery to Lyon in it.

## When

- We build the bikes in the second week of January.
- They leave our workshop on 18 January.
- You have them two days later.

## Service

Bring any bike back in the first year, and we repair it for free. After that a yearly check costs €45.

## Payment

Half is due when you order, and the other half when the bikes arrive. The offer stands until 31 January 2027.

We look forward to working with you.

**The sales team**
`,
    page: { footer: "Offer for Mori Cycles", pageNumbers: true },
  },
};

export const plan = {
  name: "Spring campaign",
  markdown: `# Spring campaign

We want families to try a cargo bike before the summer.

## Goals

- [ ] 200 test rides by the end of April
- [ ] 40 cargo bikes sold
- [x] A page where people book a ride

The rides come first, and the sales follow.

\`\`\`little-ui
<BarChart label="Test rides and sales" category="month" data={[
  { month: "February", "Test rides": 30, "Bikes sold": 5 },
  { month: "March", "Test rides": 70, "Bikes sold": 13 },
  { month: "April", "Test rides": 100, "Bikes sold": 22 },
]} />
\`\`\`

## From a ride to a bike

\`\`\`mermaid
flowchart TD
  A([A family books a ride]) --> B[They ride in the park]
  B --> C{Do they like it?}
  C -->|Yes| D[We make an offer]
  C -->|Not sure| E[They take a bike home for a weekend]
  E --> D
  D --> F([They pick up their bike])
\`\`\`

## Who does what

| Part | Who | By |
| --- | --- | --- |
| Photos | Field | 20 January |
| Booking page | Office | done |
| Test bikes | Workshop | 15 February |

## Ideas

1. Ride days in three parks, each with a coffee stand.
2. A weekend with the bike for families who can't decide.
3. A short film of a morning on the way to school.

> A family that rides once comes back. In autumn, one in four bought a bike.

## Open questions

How many test bikes can the workshop spare in March? The stock is low until the next delivery.
`,
};

export const budget = {
  name: "Monthly budget",
  sheets: [{ name: "Budget", rows: [
    ["What", "January", "February", "March", "Together"],
    ["Rent", 4200, 4200, 4200, "=SUM(B2:D2)"],
    ["Wages", 18500, 18500, 19200, "=SUM(B3:D3)"],
    ["Parts", 7300, 6900, 8800, "=SUM(B4:D4)"],
    ["Marketing", 900, 1600, 2400, "=SUM(B5:D5)"],
    ["All of it", "=SUM(B2:B5)", "=SUM(C2:C5)", "=SUM(D2:D5)", "=SUM(E2:E5)"],
  ] }],
  changes: [
    { format: "B2:E6", number: "#,##0" }, { format: "A6:E6", bold: true, border: "top" },
    { chart: { kind: "columns", title: "What we spend", stacked: true }, data: "A1:D5", at: "G2" },
  ],
};

export const meeting = {
  name: "Team meeting",
  slides: [
    { title: "Team meeting", body: "Week 1, 2027" },
    { title: "City 2 sells best", body: "- Four of ten bikes are a City 2\n- Green is the favorite color\n- Lyon orders the most", chart: { kind: "columns", rows: [["", "Sold"], ["City 2", 41], ["Trail 3", 24], ["Cargo 1", 18], ["Kids 1", 12]] } },
    { title: "Three things to decide", body: "- Do we order more Cargo 1 now?\n- Who takes the ride days in March?\n- When is the workshop closed?", notes: "Ten minutes for each." },
    { title: "Who does what", table: [["What", "Who", "By"], ["Order Cargo 1", "Office", "8 January"], ["Ride days", "Field", "15 January"], ["Closing days", "Workshop", "20 January"]] },
  ],
};
