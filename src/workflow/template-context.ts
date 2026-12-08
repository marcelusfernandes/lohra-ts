import type Database from "better-sqlite3";
export function templateContext(
  _home: string,
  _database: Database.Database,
  _warn: (message: string) => void,
): string {
  throw new Error("not implemented: templateContext");
}
