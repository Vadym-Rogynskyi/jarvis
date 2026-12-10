#!/usr/bin/env node
// Entry point for the `jarvis` command (works on Windows, macOS and Linux).
// `npm link` once in the repo, then run `jarvis` from any folder.
import { register } from "tsx/esm/api";

register();
const { run } = await import("../src/jarvis/cli/main.ts");
process.exitCode = await run(process.argv.slice(2));
