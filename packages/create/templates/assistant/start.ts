import { run, connected } from "./connect.ts";

// `npm start` starts everything on this computer. The first time it also puts the assistant into LittleDB.
// Without LittleDB, use `npm run dev`: a stand-in with a small script plays the assistant then.

if (connected() || await run()) {
  process.loadEnvFile(".env.local");
  await import("./dev.ts");
} else process.exitCode = 1;
