// Minimal ZIP reader over a Blob/File. Supports stored + deflate entries, ZIP64, nested reads.
// Reads only the bytes it needs via Blob.slice, so large exports don't have to fit in memory.

const SIG_EOCD = 0x06054b50;
const SIG_Z64_LOC = 0x07064b50;
const SIG_Z64_EOCD = 0x06064b50;
const SIG_CEN = 0x02014b50;
const SIG_LOC = 0x04034b50;

async function readBytes(blob, start, end) {
  return new DataView(await blob.slice(start, end).arrayBuffer());
}

function u64(dv, off) {
  return dv.getUint32(off, true) + dv.getUint32(off + 4, true) * 0x100000000;
}

export async function isZip(blob) {
  if (blob.size < 4) return false;
  const dv = await readBytes(blob, 0, 4);
  return dv.getUint32(0, true) === SIG_LOC;
}

/** List entries: [{ name, method, compSize, size, offset, encrypted }] */
export async function listZip(blob) {
  const size = blob.size;
  const tailLen = Math.min(size, 65535 + 22 + 20);
  const tailStart = size - tailLen;
  const tail = await readBytes(blob, tailStart, size);
  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) === SIG_EOCD) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a valid zip file (no end-of-central-directory record)');

  let count = tail.getUint16(eocd + 10, true);
  let cdSize = tail.getUint32(eocd + 12, true);
  let cdOffset = tail.getUint32(eocd + 16, true);

  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const loc = eocd - 20;
    if (loc >= 0 && tail.getUint32(loc, true) === SIG_Z64_LOC) {
      const z64Off = u64(tail, loc + 8);
      const z = await readBytes(blob, z64Off, z64Off + 56);
      if (z.getUint32(0, true) !== SIG_Z64_EOCD) throw new Error('Corrupt ZIP64 record');
      count = u64(z, 32);
      cdSize = u64(z, 40);
      cdOffset = u64(z, 48);
    }
  }

  const cd = await readBytes(blob, cdOffset, cdOffset + cdSize);
  const entries = [];
  const utf8 = new TextDecoder('utf-8');
  const latin1 = new TextDecoder('latin1');
  let p = 0;
  for (let k = 0; k < count && p + 46 <= cd.byteLength; k++) {
    if (cd.getUint32(p, true) !== SIG_CEN) break;
    const flags = cd.getUint16(p + 8, true);
    const method = cd.getUint16(p + 10, true);
    let compSize = cd.getUint32(p + 20, true);
    let usize = cd.getUint32(p + 24, true);
    const nameLen = cd.getUint16(p + 28, true);
    const extraLen = cd.getUint16(p + 30, true);
    const commentLen = cd.getUint16(p + 32, true);
    let offset = cd.getUint32(p + 42, true);
    const nameBytes = new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nameLen);
    const name = (flags & 0x800 ? utf8 : utf8).decode(nameBytes) || latin1.decode(nameBytes);

    // ZIP64 extra field
    let e = p + 46 + nameLen;
    const eEnd = e + extraLen;
    while (e + 4 <= eEnd) {
      const id = cd.getUint16(e, true);
      const len = cd.getUint16(e + 2, true);
      if (id === 0x0001) {
        let q = e + 4;
        if (usize === 0xffffffff) { usize = u64(cd, q); q += 8; }
        if (compSize === 0xffffffff) { compSize = u64(cd, q); q += 8; }
        if (offset === 0xffffffff) { offset = u64(cd, q); q += 8; }
      }
      e += 4 + len;
    }

    entries.push({ name, method, compSize, size: usize, offset, encrypted: !!(flags & 1), isDir: name.endsWith('/') });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** Return a Blob with the (decompressed) contents of an entry. */
export async function readEntry(blob, entry) {
  if (entry.encrypted) throw new Error(`${entry.name} is encrypted`);
  const h = await readBytes(blob, entry.offset, entry.offset + 30);
  if (h.getUint32(0, true) !== SIG_LOC) throw new Error(`Corrupt zip entry ${entry.name}`);
  const start = entry.offset + 30 + h.getUint16(26, true) + h.getUint16(28, true);
  const raw = blob.slice(start, start + entry.compSize);
  if (entry.method === 0) return raw;
  if (entry.method === 8) {
    const stream = raw.stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return await new Response(stream).blob();
  }
  throw new Error(`Unsupported compression method ${entry.method} for ${entry.name}`);
}
