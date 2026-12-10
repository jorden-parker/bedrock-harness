#!/usr/bin/env node
import { loadEnvFiles } from "./config.js";
import { main } from "./main.js";
import { color } from "./ui.js";

loadEnvFiles();
main().catch((error) => {
  console.error(color.red((error as Error).message));
  process.exit(1);
});
