// Minecraft's NBT format (level.dat, servers.dat), read only. Big-endian tags; level.dat is gzipped, servers.dat
// isn't. Arrays of numbers are skipped (SwapDeck never needs them), so a large world never costs much memory.

const zlib = require('zlib');

const MAX_DEPTH = 64;

function readTag(buf, pos, type, depth) {
  if (depth > MAX_DEPTH) throw new Error('NBT nested too deep');
  switch (type) {
    case 1: return [buf.readInt8(pos), pos + 1];
    case 2: return [buf.readInt16BE(pos), pos + 2];
    case 3: return [buf.readInt32BE(pos), pos + 4];
    case 4: return [Number(buf.readBigInt64BE(pos)), pos + 8];
    case 5: return [buf.readFloatBE(pos), pos + 4];
    case 6: return [buf.readDoubleBE(pos), pos + 8];
    case 7: return [null, pos + 4 + buf.readInt32BE(pos)];
    case 8: { const n = buf.readUInt16BE(pos); return [buf.toString('utf8', pos + 2, pos + 2 + n), pos + 2 + n]; }
    case 9: {
      const inner = buf.readInt8(pos), n = buf.readInt32BE(pos + 1), out = [];
      let p = pos + 5;
      for (let i = 0; i < n; i++) { const [v, next] = readTag(buf, p, inner, depth + 1); out.push(v); p = next; }
      return [out, p];
    }
    case 10: {
      const out = {};
      let p = pos;
      for (;;) {
        const t = buf.readInt8(p); p += 1;
        if (t === 0) return [out, p];
        const n = buf.readUInt16BE(p), key = buf.toString('utf8', p + 2, p + 2 + n);
        const [v, next] = readTag(buf, p + 2 + n, t, depth + 1);
        out[key] = v; p = next;
      }
    }
    case 11: return [null, pos + 4 + 4 * buf.readInt32BE(pos)];
    case 12: return [null, pos + 4 + 8 * buf.readInt32BE(pos)];
    default: throw new Error('Unknown NBT tag ' + type);
  }
}

// The root compound of an NBT file, or null when the file isn't NBT.
function parse(raw) {
  let buf = raw;
  if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
  if (buf.readInt8(0) !== 10) return null;
  const nameLen = buf.readUInt16BE(1);
  return readTag(buf, 3 + nameLen, 10, 0)[0];
}

module.exports = { parse };
