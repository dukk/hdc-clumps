import { createInflateRaw } from "node:zlib";
import { createReadStream, createWriteStream } from "node:fs";
import { open } from "node:fs/promises";
import { basename } from "node:path";
import { pipeline } from "node:stream/promises";

const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CD_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

/**
 * @param {import("node:fs/promises").FileHandle} fh
 * @param {number} position
 * @param {number} length
 */
async function readAt(fh, position, length) {
  const buf = Buffer.alloc(length);
  const { bytesRead } = await fh.read(buf, 0, length, position);
  if (bytesRead !== length) throw new Error("zip ended before the expected header");
  return buf;
}

/**
 * @param {Buffer} extra
 * @param {{ compressedSize: number, uncompressedSize: number, localOffset: number }} sizes
 */
function applyZip64Extra(extra, sizes) {
  let offset = 0;
  while (offset + 4 <= extra.length) {
    const id = extra.readUInt16LE(offset);
    const size = extra.readUInt16LE(offset + 2);
    const body = extra.subarray(offset + 4, offset + 4 + size);
    if (id === 0x0001) {
      let cursor = 0;
      if (sizes.uncompressedSize === 0xffffffff) {
        sizes.uncompressedSize = Number(body.readBigUInt64LE(cursor));
        cursor += 8;
      }
      if (sizes.compressedSize === 0xffffffff) {
        sizes.compressedSize = Number(body.readBigUInt64LE(cursor));
        cursor += 8;
      }
      if (sizes.localOffset === 0xffffffff) {
        sizes.localOffset = Number(body.readBigUInt64LE(cursor));
      }
      return;
    }
    offset += 4 + size;
  }
}

/**
 * Stream one zip member to destPath. Supports stored and deflated entries, including ZIP64.
 * @param {string} zipPath
 * @param {string} entryName
 * @param {string} destPath
 */
export async function extractZipEntry(zipPath, entryName, destPath) {
  const fh = await open(zipPath, "r");
  try {
    const stat = await fh.stat();
    const tailLen = Math.min(stat.size, 65557);
    const tail = await readAt(fh, stat.size - tailLen, tailLen);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === EOCD_SIG) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error("zip end of central directory was not found");

    let entries = tail.readUInt16LE(eocd + 10);
    let cdSize = tail.readUInt32LE(eocd + 12);
    let cdOffset = tail.readUInt32LE(eocd + 16);
    if (entries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      const locatorAt = stat.size - tailLen + eocd - 20;
      if (locatorAt < 0) throw new Error("zip64 locator is missing");
      const locator = await readAt(fh, locatorAt, 20);
      if (locator.readUInt32LE(0) !== ZIP64_LOCATOR_SIG) throw new Error("zip64 locator is missing");
      const zip64At = Number(locator.readBigUInt64LE(8));
      const zip64 = await readAt(fh, zip64At, 56);
      if (zip64.readUInt32LE(0) !== ZIP64_EOCD_SIG) throw new Error("zip64 end of central directory is missing");
      entries = Number(zip64.readBigUInt64LE(32));
      cdSize = Number(zip64.readBigUInt64LE(40));
      cdOffset = Number(zip64.readBigUInt64LE(48));
    }

    const cd = await readAt(fh, cdOffset, cdSize);
    let cursor = 0;
    /** @type {{ method: number, compressedSize: number, localOffset: number, flags: number } | null} */
    let found = null;
    for (let i = 0; i < entries; i++) {
      if (cursor + 46 > cd.length || cd.readUInt32LE(cursor) !== CD_SIG) {
        throw new Error("zip central directory is truncated");
      }
      const flags = cd.readUInt16LE(cursor + 8);
      const method = cd.readUInt16LE(cursor + 10);
      const sizes = {
        compressedSize: cd.readUInt32LE(cursor + 20),
        uncompressedSize: cd.readUInt32LE(cursor + 24),
        localOffset: cd.readUInt32LE(cursor + 42),
      };
      const nameLen = cd.readUInt16LE(cursor + 28);
      const extraLen = cd.readUInt16LE(cursor + 30);
      const commentLen = cd.readUInt16LE(cursor + 32);
      const name = cd.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
      const extra = cd.subarray(cursor + 46 + nameLen, cursor + 46 + nameLen + extraLen);
      applyZip64Extra(extra, sizes);
      if (basename(name) === entryName || name === entryName) {
        found = { method, compressedSize: sizes.compressedSize, localOffset: sizes.localOffset, flags };
      }
      cursor += 46 + nameLen + extraLen + commentLen;
    }
    if (!found) throw new Error(`zip does not contain ${entryName}`);
    if (found.flags & 0x1) throw new Error("encrypted zip entries are not supported");
    if (found.method !== 0 && found.method !== 8) {
      throw new Error(`zip compression method ${found.method} is not supported`);
    }

    const local = await readAt(fh, found.localOffset, 30);
    if (local.readUInt32LE(0) !== LOCAL_SIG) throw new Error("zip local header is missing");
    const dataStart = found.localOffset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
    const source = createReadStream(zipPath, {
      start: dataStart,
      end: dataStart + found.compressedSize - 1,
    });
    const dest = createWriteStream(destPath);
    if (found.method === 0) await pipeline(source, dest);
    else await pipeline(source, createInflateRaw(), dest);
  } finally {
    await fh.close();
  }
}
