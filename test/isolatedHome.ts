import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "harness-home-"));
process.env.HOME = isolatedHome;
process.env.USERPROFILE = isolatedHome;
