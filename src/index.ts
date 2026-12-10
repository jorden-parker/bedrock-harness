#!/usr/bin/env node
import { ENV_FILE } from "./config.js";
import { start } from "./main.js";

start(ENV_FILE);
