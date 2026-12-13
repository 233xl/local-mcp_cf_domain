import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const execFileAsync = promisify(execFile);
export const root = fileURLToPath(new URL("../../", import.meta.url));

const deferredTempDirs = [];
test.after(async () => {
  for (const dir of deferredTempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

export async function temporary(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "local-mcp-"));
  t.after(async () => {
    try {
      await rm(dir, { recursive: true, force: true });
    } catch (err) {
      if (err && (err.code === "EBUSY" || err.code === "EPERM" || err.code === "ENOTEMPTY")) {
        deferredTempDirs.push(dir);
        return;
      }
      throw err;
    }
  });
  return dir;
}

export function listZipEntryNames(zipBuf) {
  const names = [];
  for (let i = 0; i <= zipBuf.length - 46; i += 1) {
    if (zipBuf.readUInt32LE(i) !== 0x02014b50) continue;
    const nameLen = zipBuf.readUInt16LE(i + 28);
    const extraLen = zipBuf.readUInt16LE(i + 30);
    const commentLen = zipBuf.readUInt16LE(i + 32);
    if (i + 46 + nameLen > zipBuf.length) continue;
    names.push(zipBuf.subarray(i + 46, i + 46 + nameLen).toString("utf8"));
    i += 46 + nameLen + extraLen + commentLen - 1;
  }
  return names;
}


export function buildRawTestZipBuffer(entries) {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, "utf8");
    const dataBuf = Buffer.isBuffer(item.data) ? item.data : Buffer.from(String(item.data || ""), "utf8");
    const crc = crc32(dataBuf);
    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0x0800, 6);
    localHdr.writeUInt16LE(0, 8);
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(dataBuf.length, 18);
    localHdr.writeUInt32LE(dataBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    locals.push(localHdr, nameBuf, dataBuf);

    const cenHdr = Buffer.alloc(46);
    cenHdr.writeUInt32LE(0x02014b50, 0);
    cenHdr.writeUInt16LE(0x031e, 4);
    cenHdr.writeUInt16LE(20, 6);
    cenHdr.writeUInt16LE(0x0800, 8);
    cenHdr.writeUInt16LE(0, 10);
    cenHdr.writeUInt32LE(crc, 16);
    cenHdr.writeUInt32LE(dataBuf.length, 20);
    cenHdr.writeUInt32LE(dataBuf.length, 24);
    cenHdr.writeUInt16LE(nameBuf.length, 28);
    cenHdr.writeUInt32LE(item.externalAttributes || 0, 38);
    cenHdr.writeUInt32LE(offset, 42);
    centrals.push(cenHdr, nameBuf);
    offset += localHdr.length + nameBuf.length + dataBuf.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}
