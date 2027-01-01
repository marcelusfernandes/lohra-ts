import { readSync } from "node:fs";

interface ShortFile {
  readonly bytes: Buffer;
  readonly pageSize: number;
  readonly pages: number;
  readonly physical: number;
}

const MAX_PREFIX = 64 * 1024 * 1024;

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

// Mesmo com a base principal completa, o SQLite pode ignorar um WAL
// cuja soma inicial falhe. Nesse caso uma ação já concluída pareceria aberta.
export function walHeader(bytes: Buffer, pageSize: number) {
  const magic = bytes.readUInt32BE(0);
  if (
    (magic !== 0x377f0682 && magic !== 0x377f0683) ||
    bytes.readUInt32BE(4) !== 3007000 ||
    bytes.readUInt32BE(8) !== pageSize
  )
    return null;
  const sum = checksum(magic === 0x377f0682);
  sum.add(bytes, 0, 24);
  return sum.matches(bytes, 24) ? sum : null;
}

// Um checkpoint parcial pode copiar a página 1 antes das últimas páginas
// que ela anuncia. Exija o prefixo confirmado que explica esse cabeçalho.
// A partir daí o SQLite decide qual é o snapshot atual, inclusive se houver
// novos commits ou um frame incompleto após uma queda.
export function walCoverage(
  fd: number,
  size: bigint,
  generation: Buffer,
  file: ShortFile,
  sum: ReturnType<typeof checksum>,
) {
  const { physical, pages, pageSize } = file;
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
  for (let offset = 32; offset + frameSize <= Number(size); offset += frameSize) {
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
    if (page > physical && page <= pages && page !== reserved && !seen[index]) {
      seen[index] = 1;
      missing--;
    }
    if (matched && missing === 0 && frame.readUInt32BE(4) === pages) return "covered";
  }
  return "format";
}
