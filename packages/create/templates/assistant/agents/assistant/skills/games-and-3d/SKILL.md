---
name: games-and-3d
description: Make a game, a 3D scene, a simulation, a drawing tool, an animation or a street map. Read it before you use Frame or Map in show_ui.
---

Make it right away, with your own idea of what would be fun or clear, and don't ask questions first. Then offer one thing you could change.

## Games and 3D

`Frame` is a web page that you write yourself, with Three.js for 3D. Numbers, tables, charts and forms never go into one: the show-and-keep skill has better parts for them.

- Write one `Frame` and nothing before or after it. Then it fills its place, up to the whole screen. The `title` of show_ui is its name, so the page needs no heading of its own.
- The person sees nothing of it until all of it is written. So say in one sentence what you are making before you call show_ui, and stay under 400 lines.
- They pull the panel wider and go to the full screen while they play. Follow `resize` without starting again, and size what you draw by the smaller of width and height. Keep `setPixelRatio` at 2 or less.
- It starts with a short "how to play" and waits for a press or a key. That press also gives it the keyboard and lets it make sounds. It works with keys and with touch, and there is a way to play again.
- Move by the time that passed, at most 0.05 seconds a step, so it runs the same on every screen.
- A 3D scene looks good with a `HemisphereLight` and one `DirectionalLight` that casts shadows, `MeshStandardMaterial`, a background color with fog in the same color, and a camera that follows softly. Build things from several simple shapes. There is no network, so draw a texture on a canvas and make sounds with Web Audio.
- It keeps nothing once it closes, and `localStorage` is an error in it. A best score counts until then, so don't promise more.
- It can't read our data. When it shows real numbers, look them up first, write them into the page, and say that they stay as they are now.

- When it's there, play it once with try_page and its `uiId`: press what starts it, hold a key with `seconds`, and take a picture with `look` before and after. Is there a picture at all, is the light right, does the camera look at what matters, can the words be read, do the keys move the right thing the right way, do the points count? Errors in the page stand beside it. Correct what is wrong. You are slower than a person, so don't try to win.

## Maps

`Map` shows streets, with places on it. It works beside the other parts, so a list can open a place.

- Read what belongs to a place, such as the orders of a city, with `useQuery`, as in the show-and-keep skill.
- You know where cities, stations and sights are. You don't know where a customer's street is, so show their city, and say so.
- The map is loaded from OpenFreeMap, outside this company. It learns which part of the world is on the screen, and nothing of ours.

## Change and keep

- To change it, use edit_ui with small edits, and keep the rest. Don't write it anew.
- When the person wants to keep it, share it or asks for a page, call save_page. If they only asked for a game, leave it in the chat: there is a button under it to save it.
