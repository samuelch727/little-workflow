// OpenUI puts a floating inspector over the page in development, on top of the Send button here.
// Remove this file to get it back.
(globalThis as Record<symbol, unknown>)[Symbol.for("openui.devtools.autoMount")] = true;

// The page itself says when a query is refused. OpenUI also logs it as an error, and Next would
// answer that with a red badge over the sign-in menu, so log it as a warning. Next hooks into the
// console after this file runs, so wait for the page to load.
addEventListener("load", () => {
  const logError = console.error;
  console.error = (...args: unknown[]) =>
    (typeof args[0] === "string" && /^(Query "|\[openui\])/u.test(args[0]) ? console.warn : logError)(...args);
});

export {};
