'use strict';
/* Minimal uncompressed ZIP. Books are already compressed, and reading through Blob.slice keeps
   only one book in memory at a time, which matters on iPads with 2 GB of RAM. */
const Zip = (() => {
  const TABLE = new Uint32Array(256).map((_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xEDB88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
  function crc32(u8) { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = TABLE[(c ^ u8[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }

  function writer() {
    const parts = [], central = []; let offset = 0, count = 0;
    // fields shared by the local and central headers: flags (UTF-8 names), method 0, date 1980-01-01, crc, sizes, name length
    const common = (v, p, crc, size, nameLen) => {
      v.setUint16(p, 20, true); v.setUint16(p + 2, 0x0800, true); v.setUint16(p + 8, 33, true);
      v.setUint32(p + 10, crc, true); v.setUint32(p + 14, size, true); v.setUint32(p + 18, size, true); v.setUint16(p + 22, nameLen, true);
    };
    return {
      add(name, data) {
        const u8 = data instanceof Uint8Array ? data : new Uint8Array(data), nm = new TextEncoder().encode(name), crc = crc32(u8);
        const L = new DataView(new ArrayBuffer(30)); L.setUint32(0, 0x04034b50, true); common(L, 4, crc, u8.length, nm.length);
        const C = new DataView(new ArrayBuffer(46)); C.setUint32(0, 0x02014b50, true); C.setUint16(4, 20, true); common(C, 6, crc, u8.length, nm.length);
        C.setUint32(42, offset, true);
        parts.push(L.buffer, nm, new Blob([u8])); central.push(C.buffer, nm);
        offset += 30 + nm.length + u8.length; count++;
      },
      finish() {
        const cd = new Blob(central), E = new DataView(new ArrayBuffer(22));
        E.setUint32(0, 0x06054b50, true); E.setUint16(8, count, true); E.setUint16(10, count, true);
        E.setUint32(12, cd.size, true); E.setUint32(16, offset, true);
        return new Blob([...parts, cd, E.buffer], { type: 'application/zip' });
      },
    };
  }

  async function open(blob) {
    const base = Math.max(0, blob.size - 65557), tail = new DataView(await blob.slice(base).arrayBuffer());
    let e = tail.byteLength - 22; while (e >= 0 && tail.getUint32(e, true) !== 0x06054b50) e--;
    if (e < 0) throw new Error('Incomplete or not a zip file');
    const count = tail.getUint16(e + 10, true), at = tail.getUint32(e + 16, true);
    const cd = new DataView(await blob.slice(at, at + tail.getUint32(e + 12, true)).arrayBuffer());
    const files = new Map();
    for (let i = 0, p = 0; i < count; i++) {
      if (cd.getUint32(p, true) !== 0x02014b50) throw new Error('Damaged zip file');
      const n = cd.getUint16(p + 28, true);
      files.set(new TextDecoder().decode(new Uint8Array(cd.buffer, p + 46, n)),
        { method: cd.getUint16(p + 10, true), crc: cd.getUint32(p + 16, true), size: cd.getUint32(p + 20, true), at: cd.getUint32(p + 42, true) });
      p += 46 + n + cd.getUint16(p + 30, true) + cd.getUint16(p + 32, true);
    }
    return {
      has: name => files.has(name),
      async read(name) {
        const f = files.get(name); if (!f) throw new Error('Missing ' + name);
        if (f.method !== 0) throw new Error('Unsupported compression');
        const h = new DataView(await blob.slice(f.at, f.at + 30).arrayBuffer());
        const start = f.at + 30 + h.getUint16(26, true) + h.getUint16(28, true);
        const buf = await blob.slice(start, start + f.size).arrayBuffer();
        if (buf.byteLength !== f.size || crc32(new Uint8Array(buf)) !== f.crc) throw new Error('Damaged file ' + name);
        return buf;
      },
    };
  }
  return { writer, open };
})();
