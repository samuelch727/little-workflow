#!/usr/bin/env node
import { withEnvironmentProxy } from "./cli/proxy.js";
import { formatCliError } from "./cli/network.js";

// A reader such as `head` can close the pipe before the output ends. Stop as SIGPIPE would.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE") process.exit(141);
    throw error;
  });
}

withEnvironmentProxy(async () => {
  const { main } = await import("./cli/main.js");
  await main(process.argv.slice(2));
}).catch((error) => {
  console.error(formatCliError(error, { verbose: process.argv.includes("--verbose") }));
  process.exitCode = 1;
});
