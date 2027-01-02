import { strict as assert } from "node:assert";
import { appendFileSync, readFileSync } from "node:fs";
import process from "node:process";

appendFileSync(process.argv[2], "run\n");
assert.equal(process.argv[3], "literal privado 1446");
assert.equal(readFileSync("total.txt", "utf8"), "72\n");
