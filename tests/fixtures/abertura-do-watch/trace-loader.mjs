import { writeSync } from "node:fs";
import { URL } from "node:url";

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  const path = new URL(url).pathname;
  const module = path.match(
    /\/(?:src|dist)\/(cli|commands\/(?:chat|dashboard|serve|watch))\.[jt]s$/u,
  )?.[1];
  if (module !== undefined) writeSync(2, `lohra-load: ${module}\n`);
  return result;
}
