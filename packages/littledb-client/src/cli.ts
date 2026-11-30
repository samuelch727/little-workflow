#!/usr/bin/env node
import { withEnvironmentProxy } from "./cli/proxy.js";
import { formatCliError } from "./cli/network.js";
withEnvironmentProxy(async () => {
  const { main } = await import("./cli/main.js");
  await main(process.argv.slice(2));
}).catch((error) => {
  console.error(formatCliError(error, { verbose: process.argv.includes("--verbose") }));
  process.exitCode = 1;
});
