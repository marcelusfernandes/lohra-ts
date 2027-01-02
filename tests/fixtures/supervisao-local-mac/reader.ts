import Database from "better-sqlite3";

const [, , path, parent] = process.argv;
if (!path || process.ppid !== Number(parent) || !process.send)
  throw new Error("incorrect SQLite reader process");

const database = new Database(path, { readonly: true, fileMustExist: true });
database.exec("BEGIN");
const reserved = database
  .prepare("SELECT count(*) AS reserved FROM main.chat_supervision_attempts")
  .get();
process.send(reserved);
process.once("message", () => {
  database.exec("COMMIT");
  database.close();
  process.disconnect?.();
});
