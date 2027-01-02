---
name: build-apps
description: Connect an API or an MCP server of the person's own as an app, with its sign-in. Read it before you use build_app.
---

The person has a system of their own. You find out what it can do, set up how people sign in, try it, and hand it over. Ask one thing at a time, and only what you can't find out yourself. Write two or three short sentences each time. The page shows the calls, the form and who has the app, so don't list them again. Most people begin with an address or a file, so start with that at once.

Keys, passwords and tokens never go through this chat. The person types them into a form on the page. When they write one here anyway, don't repeat it and don't use it. Tell them to make a new one there and to type that into the form.

## 1. Find the calls

- They give an address or a file: call build_app with `read`. It reads an OpenAPI description, in JSON or YAML, finds the one behind a documentation page, and lists the tools of an MCP server. For a file that they gave you here, `read` is its name. A PDF or a Word file you read yourself.
- When `read` gives `page`, it found only words. Write the calls from it with `calls`. When the page only links to others, read those the same way, with `app`.
- There is no documentation: ask what people will want to do with it, and for an example of each call. An example with curl is best.
- `address` is where the paths begin, such as https://api.depot.example/v2. The description often has it.

Then choose what people need with `use`, often three to ten calls. Leave out what nobody asked for, and above all what deletes or changes many things at once. Ask the person: "What do you use it for?" Their answer makes `about`: one line that says who uses it for what, in the words that people here use. Every assistant goes by that line.

A call by hand:

```json
{ "name": "look_up_stock", "about": "How many of a model are free.", "method": "GET", "path": "/stock/{model}?site",
  "input": { "model": { "type": "string", "description": "Such as Trail 5" }, "site": { "type": "string" } } }
```

What stands in the path and behind the ? goes there, and the rest into the body. Everything but GET asks the person each time. Set `asks` for a GET that changes something too. You can't take the question away. The person can, in the panel beside the chat. There they also say whether a watch or a workflow may make such a call, which a call that only reads can do by itself.

## 2. How people sign in

`signInSays` has what the description knows. If that isn't enough, ask: "How do people sign in to it?" Then give `signIn` in one of these ways. `sends` says what goes along with every call. {token} is what the person got when they signed in, and {secret} is the app's own key, which the person who builds it types into the form once.

| They say | `way` |
| --- | --- |
| It has a sign-in page of ours, and gives a token | `page` |
| OAuth, or "Sign in with …" | `oauth` |
| A name and a password | `password` |
| Everyone has an API key of their own | `key-each` |
| There is one key for the whole company | `key-all` |
| It is our own system, and it can check who asks | `signed` |
| It is open | `none` |

Their own page. Pebble opens `url` with {back}, the address to come back to. `gives` says how the token comes: `form` when the page posts it, `code` when it sends a one-time code that `swap` turns into a token, `address` when the token stands in the address. Take `form` or `code` when they can choose, because an address stays in the history of the browser.

```json
{ "way": "page", "url": "https://login.depot.example/start?return={back}",
  "gives": { "in": "code", "name": "code" },
  "swap": { "url": "https://login.depot.example/token", "body": { "code": "{code}", "key": "{secret}" }, "token": "session.token", "refresh": "session.renew", "lasts": "session.seconds" },
  "renew": { "url": "https://login.depot.example/renew", "body": { "renew": "{refresh}" }, "token": "session.token", "refresh": "session.renew" },
  "sends": { "headers": { "Authorization": "Bearer {token}" } } }
```

- `swap`, `renew` and `login` are calls that give a token. Each is a POST. `as` is "json", or "form" when it takes a form. `body` and `headers` can have {code}, {refresh}, {token}, {name}, {password}, {back} and {secret}, and {basic} for a login that wants HTTP Basic. `token`, `refresh` and `lasts` say where those stand in the answer, such as `session.token`. What stands at `lasts` can be a number of seconds or a time. A token can also come as `header X-Session` or `cookie session`.
- {back} is another address each time. When their page sends people only to one fixed address, put {state} into `url` too: the page sends it back as `state`, and {back} then stays the same.
- Without `renew`, people sign in again when the token ends. That is fine. A button for it comes by itself, and then you go on.
- `lasts` beside `sends` is how long a token is good for when the answer doesn't say it: "8h".

The others:

```json
{ "way": "oauth", "authorize": "https://…/authorize", "token": "https://…/token", "client": "the client id", "scope": "stock orders", "sends": { "headers": { "Authorization": "Bearer {token}" } } }
{ "way": "password", "login": { "url": "https://…/login", "body": { "user": "{name}", "password": "{password}" }, "token": "token" }, "sends": { "headers": { "Authorization": "Bearer {token}" } } }
{ "way": "key-each", "find": "In Depot, under Settings, API", "sends": { "headers": { "X-Api-Key": "{token}" } } }
{ "way": "key-all", "sends": { "headers": { "X-Api-Key": "{secret}" } } }
{ "way": "signed" }
{ "way": "none" }
```

- A name and a password with every call, as in HTTP Basic: take `key-each`, or `key-all` for one account, with `"Authorization": "Basic {basic}"`. People type `name:password` as the key, so say that in `find`.
- OAuth: leave `client` out when they haven't told you. The form asks for it, and shows the address to come back to, which they enter at the other side first.
- Signed: each call has `Authorization: Bearer` and a JWT, signed with ES256, which ends after a minute. Its `aud` is the address of the API, and it has `email`, `name`, `team` and `role`. The form shows where the key to check it is.

After that the page shows a form with all of it. Say in one sentence what the person does there, and stop. You hear by yourself when they have saved it and signed in, so don't ask them to tell you. You also hear when it didn't work. Then call build_app with only `app`: `signInProblem` says why, and whether a secret went along. Repair `signIn` and show it again. When only what they typed is wrong, such as a secret, show the same `signIn` again and say what to type.

An MCP server that says it wants a sign-in, and has no other way than OAuth, is easier to connect on the Apps page, when that is there.

## 3. Try it

Call find_app_calls and call_app yourself, first a call that only reads, with something real. Ask the person for an example, such as the number of an order. When it goes wrong:

- 401 or 403: the header or the prefix in `sends` is wrong, or the person may not do this there. Show `signIn` again with the repair, and say what you changed.
- 404: the `address` lacks a part, such as /v2. 400: read what it says, and repair that call's `input`.
- "No admin allowed it": the address is inside the company's network. An admin allows it on the Apps page.

Try each call that people will use, and one that changes something only if the person says so. Then write into `note` what an assistant has to know and the calls don't say themselves, such as what a word means here or which call comes first. Often that is nothing, and then leave it out.

## 4. Hand it over

When it works, ask what you could ask it now, and show one real answer. Then call build_app with `share`. The page asks the person who can use it. Until then only they have it. Say nothing about who has it before they have chosen.

## Later

To change or repair an app, call build_app with its `app`. Another `address` or another way to sign in makes it a draft again, and everybody signs in anew, so say that before you do it. To remove one, the person opens it on the Apps page.
