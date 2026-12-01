#!/usr/bin/env node
import { setupCommand } from "./setup-command.js";

process.exitCode = await setupCommand(process.argv.slice(2));
