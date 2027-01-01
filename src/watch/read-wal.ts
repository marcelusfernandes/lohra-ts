import { readSync, type BigIntStats } from "node:fs";

interface ShortFile {
  readonly bytes: Buffer;
  readonly pageSize: number;
  readonly pages: number;
  readonly physical: number;
}

const MAX_PREFIX = 64 * 1024 * 1024;
let verified:
  | {
      readonly file: ShortFile;
      readonly wal: BigIntStats;
      readonly generation: Buffer;
    }
  | undefined;

// SQLite, formato em disco, §§ 4.1–4.2. A soma é cumulativa e usa a
// ordem indicada pelo magic. O resultado gravado é sempre big-endian.
function checksum(littleEndian: boolean) {
  let a = 0;
  let b = 0;
  return {
    add(bytes: Buffer, start: number, end: number) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let i = start; i < end; i += 8) {
        a = (a + b + view.getUint32(i, littleEndian)) >>> 0;
        b = (b + a + view.getUint32(i + 4, littleEndian)) >>> 0;
      }
    },
    matches(bytes: Buffer, offset: number) {
      return a === bytes.readUInt32BE(offset) && b === bytes.readUInt32BE(offset + 4);
    },
  };
}

// Um checkpoint parcial pode copiar a página 1 antes das últimas páginas
// que ela anuncia. Exija o prefixo confirmado que explica esse cabeçalho.
// A partir daí o SQLite decide qual é o snapshot atual, inclusive se houver
// novos commits ou um frame incompleto após uma queda.
export function walCoverage(fd: number, wal: BigIntStats, generation: Buffer, file: ShortFile) {
  if (
    verified?.file === file &&
    verified.wal.dev === wal.dev &&
    verified.wal.ino === wal.ino &&
    verified.generation.equals(generation) &&
    (wal.size > verified.wal.size ||
      (wal.size === verified.wal.size &&
        wal.mtimeNs === verified.wal.mtimeNs &&
        wal.ctimeNs === verified.wal.ctimeNs))
  )
    return "covered";

  const { physical, pages, pageSize } = file;
  const sum = checksum(generation.readUInt32BE(0) === 0x377f0682);
  sum.add(generation, 0, 24);
  if (!sum.matches(generation, 24)) return "format";
  const frameSize = 24 + pageSize;
  const count = pages - physical;
  if (count * frameSize > MAX_PREFIX) return "unsupported";
  const seen = new Uint8Array(count);
  const frame = Buffer.alloc(frameSize);
  const salt = generation.readBigUInt64BE(16);
  let matched = false;
  // O SQLite reserva a página que contém o primeiro byte dos locks.
  const reserved = 0x40000000 / pageSize + 1;
  let missing = count - Number(physical < reserved && reserved <= pages);
  const deadline = performance.now() + 500;
  for (let offset = 32; offset + frameSize <= Number(wal.size); offset += frameSize) {
    if (offset + frameSize > MAX_PREFIX) return "unsupported";
    if (performance.now() >= deadline) return "busy";
    if (readSync(fd, frame, 0, frameSize, offset) !== frameSize) return "busy";
    const page = frame.readUInt32BE(0);
    if (!page || frame.readBigUInt64BE(8) !== salt) return "format";
    sum.add(frame, 0, 8);
    sum.add(frame, 24, frameSize);
    if (!sum.matches(frame, 16)) return "format";
    if (page === 1) matched = file.bytes.equals(frame.subarray(24, 124));
    const index = page - physical - 1;
    if (page !== reserved && seen[index] === 0) {
      seen[index] = 1;
      missing--;
    }
    if (matched && missing === 0 && frame.readUInt32BE(4) === pages) {
      verified = { file, wal, generation };
      return "covered";
    }
  }
  return "format";
}
