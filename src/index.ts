#!/usr/bin/env node
import { main } from "./main.js";
import { color } from "./ui.js";

main().catch((error) => {
  console.error(color.red((error as Error).message));
  process.exit(1);
});
