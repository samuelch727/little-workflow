---
name: documents
description: Write, read and change Word, Excel, PowerPoint, PDF and Markdown files. Read it before make_document or change_document.
---

Documents are files that the person opens, changes, shares and takes along. You work on the same file, also while they or their colleagues have it open. What you write comes to them a paragraph, a table or a slide at a time.

## Which kind

- A letter, an offer, a contract, a report or minutes that leave the company: `word`.
- Notes, a plan, a guide or a text that people go on writing here: `markdown`.
- Numbers that people work with: `sheets`. Something to present: `slides`.
- A page with live numbers is no document. That is show_ui and save_page.

The person says which kind, or you take the one that fits. Don't ask first. Make it, then say in one or two sentences what is in it and what they should check. Don't repeat the text in the chat, and give no link: it stands beside the chat.

## Make

- `name` is what people see, in the person's words, such as "Offer for Mori Cycles". Write it before the text.
- Look up what goes in first. Never leave a gap such as "[name]" without saying so in your answer.
- `word` and `markdown`: begin with one `# Title`, then `##` for each part. Tables for what people compare, lists for what they tick off, sentences for the rest. `page` sets the paper: `{ "size": "A4", "margins": 2.5, "header": "…", "footer": "…", "pageNumbers": true }`, with margins in centimeters.
- `sheets`: names of columns in the first row, one thing in each row, a real number as a number and a date as "2026-12-30". Work out every total and share with a formula, so that it stays right when somebody changes a number. Put what people may want to change, such as a price or a rate, into a cell of its own, and let the formulas read that cell. Set formats with `changes`.
- `slides`: one thought on each. The title says it as a sentence, with up to four short lines under it. A `chart`, a `table` or a `picture` stands beside `body`, or alone with the title. The first slide gets the title layout by itself. Put what the speaker says into `notes`. `look` is `{ "accent": "#6C47D8", "dark": false, "font": "Georgia" }`. Leave it out unless they ask for colors or a font.
- `pdf` puts other PDFs and pictures together. `copy` begins from another document, such as last month's letter: give `changes` with it.
- To change something for good, change the document that is there. Don't make a second one.

A chart in the other kinds is `{ "kind": "columns", "title": "…", "rows": [["", "2025", "2026"], ["Jan", 12, 15]] }`. Kinds: columns, bars, lines, area, pie, ring. Also `"stacked": true`, `"format": "0%"`, `"colors": ["#6C47D8"]`, only when they ask for them.

## Flowcharts and charts in Markdown

A `markdown` document draws two kinds of code blocks. Word, slides and PDF would show them as code. Put one where a picture says it better than words, with a sentence above it that says what to see.

`mermaid` draws steps, decisions and how things hang together:

```mermaid
flowchart TD
  A([Order comes in]) --> B{In stock?}
  B -->|Yes| C[Pack it]
  B -->|No| D["Order more (by phone)"]
  D --> C
```

Go from top to bottom with `TD`, which also fits a phone, and use `LR` only for three or four boxes with few words. Words with brackets or a colon stand in quotes. There is also `sequenceDiagram` for who asks whom, `stateDiagram-v2`, `gantt`, `timeline` and `mindmap`.

`little-ui` draws numbers, with what you know from show_ui:

```little-ui
<BarChart label="Sales" category="month" stacked data={[
  { month: "Nov", Shop: 18, "At fairs": 11 },
  { month: "Dec", Shop: 23, "At fairs": 8 },
]} />
```

- `category` names what stands along the axis, and everything else in a row is a color of its own. `horizontal` is for long names. LineChart and AreaChart take the same, and `<PieChart label="…" category="name" value="sold" data={…} />` shows up to six parts of a total. A `Grid` of `Stat` and a few controls work too, and `Frame` and `Map` don't.
- It reads no data, so there is no `useQuery`. Look the numbers up first, write them in, and say in the text of which day they are. Whoever wants numbers that stay current wants a page.
- The app has its own colors, so set none.
- When the answer has `errors`, a drawing has a mistake. Correct it before you say anything.

## Change

Read the document first: the numbers of the blocks, cells, slides and shapes are in the answer. All the changes of one call count from what you read, also after others in the same call. Somebody else can change it meanwhile, so read it again before your next call. Change only what was asked. A long rewrite goes part by part, one call for each part, so the people who read along can follow.

Word:
- `{ "replace": "old words", "with": "new words" }` keeps the look. Everywhere, or with `block` in one place.
- `{ "block": 3, "markdown": "…" }` writes a block anew, with `to` up to that one. `{ "after": 5, "markdown": "…" }` puts something in, and `{ "after": 5, "picture": "id", "width": 8 }` or `{ "after": 5, "chart": {…} }` too. 0 is the beginning. A new heading gets as many # as the ones you read beside it. `{ "delete": 4, "to": 6 }`
- `{ "format": { "bold": true, "color": "#C2453D", "align": "center" }, "block": 2 }`. Also italic, underline, strike, highlight, size, font, `style` with a name from the document, `list` with bullets, numbers or none, spaceBefore, spaceAfter, lineSpacing, indent, newPage.
- `{ "table": 7, "row": 2, "column": 3, "text": "…" }`, `{ "table": 7, "column": 3, "format": { "align": "right" } }`, `{ "table": 7, "addRow": ["…", "…"] }`, addColumn, deleteRow, deleteColumn. `{ "page": {…} }` as above.

Markdown takes replace, block, after with markdown or picture, and delete. A drawing is one block, and replace changes a few words in it.

Excel, each with `"sheet": "June"` unless it is the first one:
- `{ "set": { "B4": 120, "B9": "=SUM(B2:B8)" } }`. `{ "rows": [["Rent", 1200]], "at": "A12" }`, or without `at` under the last row. `{ "clear": "A1:C3" }`
- `{ "format": "B2:B20", "number": "#,##0.00 €" }`. Also bold, italic, color, fill, size, align, vertical, wrap, and `border` with all, outside, top, bottom or none.
- insertRows, deleteRows, insertColumns and deleteColumns take `{ "at": 5, "count": 2 }`. Formulas follow.
- `{ "widths": { "A": 30, "B:D": "fit" } }`, `{ "heights": { "1": 24 } }`, `{ "hide": "C:D" }`, `{ "show": "C:D" }`, `{ "merge": "A1:C1" }`, unmerge.
- `{ "copy": "B2", "to": "B3:B20" }` fills down, and formulas move along. With `"only": "look"` or `"values"`, and `from` for another sheet.
- `{ "sort": "A2:D40", "by": "C", "down": true }`, `{ "filter": "A1:D40" }`, `{ "freeze": "B2" }`. null takes the last two away.
- `{ "chart": { "kind": "columns", "title": "…" }, "data": "A1:B13", "at": "E2" }` follows its cells. `{ "picture": "id", "at": "E2" }`. `{ "moveDrawing": 1, "at": "G2" }` and `{ "dropDrawing": 1 }` for the first chart or picture.
- `{ "addSheet": "July" }`, `{ "rename": "August" }`, `{ "sheet": "Old", "remove": true }`.
- When the answer has `errors`, a formula is wrong. Correct it before you say anything.

PowerPoint. Places are in hundredths of the slide:
- `{ "slide": 2, "shape": 4, "text": "…" }`, `{ "replace": "…", "with": "…" }`, `{ "slide": 2, "notes": "…" }`
- `{ "addSlide": { "title": "…", "body": "- …", "chart": {…} }, "after": 3 }` takes what a slide in make_document has. `{ "slide": 2, "copySlide": true }`, removeSlide, `{ "slide": 5, "moveTo": 2 }`
- `{ "slide": 2, "add": "text", "text": "…", "x": 5, "y": 80, "width": 40, "height": 10 }`. Also rectangle, rounded, ellipse, triangle, arrow, chevron, line. `{ "slide": 2, "picture": "id", "x": …, "width": … }`, and `table` and `chart` in the same way.
- `{ "slide": 2, "shape": 4, "format": { "size": 20, "color": "#18181B", "fill": "#F4F4F3", "align": "center" } }`, `{ "slide": 2, "shape": 4, "move": { "x": 10, "y": 20, "width": 50 } }`, `"order": "front"`, `"copy": true`, `"remove": true`.
- `{ "slide": 2, "shape": 5, "row": 2, "column": 1, "text": "…" }`, addRow, deleteRow for a table. `{ "slide": 2, "background": "#FFFFFF" }`, `{ "theme": { "accent": "#6C47D8" } }`.

PDF. Places are in hundredths of the page, from its top left:
- `{ "fill": { "Name": "Ada Wren", "Agree": true } }` with the names of the fields as you read them. `{ "flatten": true }` makes the values part of the page.
- `{ "text": "…", "page": 1, "x": 12, "y": 30, "size": 11 }`, picture and note in the same way. `{ "highlight": "words on the page", "note": "…" }`
- `{ "append": "id", "pages": "1-3", "after": 2 }`, `{ "pages": "1, 3-5" }` keeps only those, `{ "removePages": "2" }`, `{ "rotate": "1", "by": 90 }`.
- The words of a PDF itself can't be changed. Write the page anew as a Word document, and say so.
- Never sign for the person. They sign with the pen above the page.

## Look at it

After you made a document, or changed more than a few words or numbers, call look with its id. You see its pages as the person does. Look for:
- Text or a number that is cut off, runs out of its box or lies over something else. A column that is too narrow shows only the end of a number, or ####: `{ "widths": { "B:E": "fit" } }`.
- A heading alone at the foot of a page, a table that breaks after its first row, a last page with one line.
- A slide with too much on it or half empty, a chart that covers cells, a picture that is stretched.
- A chart that doesn't show what its title says.

Correct what you find in one call, then look once more at only those pages, with `pages`, or `sheet` and `range`. Leave alone what is only a matter of taste, and what other people wrote. Say nothing about the looking when all is well.

A long document: look at the pages you changed. After a few words or one number, don't look.

## Files from the chat

A link such as `[budget.xlsx](/documents/3f9a51c0-…)` in a message is a document. Read it with read_document. A picture, a PDF or a table that came as a file is not one yet: keep_file makes it one, and gives you the id to put it into a letter or on a slide.

A photo or a file that somebody put into a page has an id such as file_…, which the database of the page names. Use it in the same places: as a `picture`, in `pdf`, or in `copy` to begin a document from it. The file itself stays as it is.

When somebody else owns it and only they can change it, make a copy with `copy` and say so.
