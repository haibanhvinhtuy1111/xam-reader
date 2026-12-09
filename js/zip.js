// js/zip.js — Trình đóng gói file ZIP không phụ thuộc thư viện ngoài (ZIP Store + CRC32 chuẩn)

const CRC_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

export function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  }
  return (c ^ 0xFFFFFFFF) >>> 0;
}

export function sanitizeZipName(rawName, index = 0, usedNames = new Set()) {
  const base = String(rawName || `image_${index + 1}.jpg`)
    .replace(/[\\/:*?"<>|\x00-\x1F]+/g, '_')
    .replace(/^\.+/, '')
    .trim() || `image_${index + 1}.jpg`;
  const dot = base.lastIndexOf('.');
  const stem = (dot > 0 ? base.slice(0, dot) : base).slice(0, 64);
  const ext = dot > 0 ? base.slice(dot, dot + 10) : '.jpg';
  let name = `${stem}${ext}`;
  let dup = 2;
  while (usedNames.has(name.toLowerCase())) {
    name = `${stem}_${dup++}${ext}`;
  }
  usedNames.add(name.toLowerCase());
  return name;
}

/**
 * Đóng gói mảng { name: string, data: Uint8Array } thành ArrayBuffer ZIP chuẩn (method 0 - Store).
 * Ảnh JPEG/PNG/WebP/MP4 vốn đã nén sẵn nên Store cực nhanh, không tốn CPU điện thoại.
 */
export function buildZipBytes(entries) {
  const enc = new TextEncoder();
  const used = new Set();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  const now = new Date();
  const dosTime = ((now.getHours() & 0x1F) << 11) | ((now.getMinutes() & 0x3F) << 5) | ((now.getSeconds() >> 1) & 0x1F);
  const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 0x7F) << 9) | (((now.getMonth() + 1) & 0x0F) << 5) | (now.getDate() & 0x1F);

  let count = 0;
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i];
    if (!item || !item.data) continue;
    const data = item.data instanceof Uint8Array ? item.data : new Uint8Array(item.data);
    const nameStr = sanitizeZipName(item.name, i, used);
    const nameBytes = enc.encode(nameStr);
    const crc = crc32(data);
    const size = data.byteLength;

    // Local file header (30 bytes + filename)
    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034B50, true); // signature
    lv.setUint16(4, 20, true); // version needed
    lv.setUint16(6, 0x0800, true); // UTF-8 flag
    lv.setUint16(8, 0, true); // compression: store
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    lh.set(nameBytes, 30);

    localParts.push(lh, data);

    // Central directory header (46 bytes + filename)
    const ch = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014B50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);

    centralParts.push(ch);
    offset += lh.byteLength + size;
    count++;
  }

  let centralSize = 0;
  for (const c of centralParts) centralSize += c.byteLength;

  // End of central directory (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054B50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, count, true);
  ev.setUint16(10, count, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalLen = offset + centralSize + eocd.byteLength;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const p of localParts) { out.set(p, pos); pos += p.byteLength; }
  for (const c of centralParts) { out.set(c, pos); pos += c.byteLength; }
  out.set(eocd, pos);
  return out;
}

export function buildZipBlob(entries) {
  return new Blob([buildZipBytes(entries)], { type: 'application/zip' });
}
