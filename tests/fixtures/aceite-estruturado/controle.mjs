import { strict as assert } from "node:assert";
import { appendFileSync, readFileSync } from "node:fs";
import process from "node:process";

appendFileSync(process.argv[2], "run\n");
assert.equal(process.argv[3], "literal privado 1446");
const total = readFileSync("total.txt", "utf8");
if (total === "71\n" && process.argv[4] === "functional") {
  process.stdout.write('{"lohra_test":"functional_failure","version":1}\n');
  process.exitCode = 1;
} else {
  assert.equal(total, "72\n");
}
