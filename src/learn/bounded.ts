import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { dirname } from "node:path";

/** Read only one ordinary, unaliased file. Bound the actual read as well
 * as the metadata: the file could grow between stat and read. */
export function readLearnFile(
  path: string,
  limit: number,
  options: { readonly preserveBom?: boolean } = {},
): string {
  const parent = lstatSync(dirname(path));
  if (!parent.isDirectory()) throw new Error("Invalid learn directory or link");
  const file = lstatSync(path);
  if (!file.isFile() || file.nlink !== 1) throw new Error("Invalid learn file or link");
  if (file.size > limit) throw new Error("Learn file exceeds its size limit");
  const fd = openSync(
    path,
    constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW),
  );
  try {
    const current = fstatSync(fd);
    if (!current.isFile() || current.dev !== file.dev || current.ino !== file.ino) {
      throw new Error("Learn file changed before reading");
    }
    const bytes = Buffer.alloc(limit + 1);
    let count = 0;
    while (count < bytes.length) {
      const next = readSync(fd, bytes, count, bytes.length - count, null);
      if (next === 0) break;
      count += next;
    }
    if (count > limit) throw new Error("Learn file exceeds its size limit");
    // ignoreBOM disables the decoder’s special handling, keeping U+FEFF in the text.
    return new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: options.preserveBom ?? false,
    }).decode(bytes.subarray(0, count));
  } finally {
    closeSync(fd);
  }
}
