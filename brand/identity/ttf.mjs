// A small TrueType reader for the brand build: reads simple glyf outlines and
// advance widths so the wordmark can be written as plain SVG paths.
import { readFileSync } from "node:fs";

export function loadFont(path) {
  const b = readFileSync(path);
  const tables = {};
  for (let i = 0, n = b.readUInt16BE(4); i < n; i++) {
    const o = 12 + 16 * i;
    tables[b.toString("latin1", o, o + 4)] = b.readUInt32BE(o + 8);
  }
  const head = tables.head;
  const unitsPerEm = b.readUInt16BE(head + 18);
  const longLoca = b.readInt16BE(head + 50) === 1;
  const numGlyphs = b.readUInt16BE(tables.maxp + 4);
  const numMetrics = b.readUInt16BE(tables.hhea + 34);
  const os2 = tables["OS/2"];
  const xHeight = b.readInt16BE(os2 + 86);
  const capHeight = b.readInt16BE(os2 + 88);

  const loca = (i) =>
    longLoca ? b.readUInt32BE(tables.loca + 4 * i) : 2 * b.readUInt16BE(tables.loca + 2 * i);
  const advance = (g) => b.readUInt16BE(tables.hmtx + 4 * Math.min(g, numMetrics - 1));

  // cmap: Windows Unicode BMP, format 4
  let cmap4 = null;
  for (let i = 0, n = b.readUInt16BE(tables.cmap + 2); i < n; i++) {
    const r = tables.cmap + 4 + 8 * i;
    const sub = tables.cmap + b.readUInt32BE(r + 4);
    if (b.readUInt16BE(r) === 3 && b.readUInt16BE(r + 2) === 1 && b.readUInt16BE(sub) === 4) cmap4 = sub;
  }
  if (cmap4 === null) throw new Error("no format 4 cmap");
  function glyphIndex(code) {
    const segX2 = b.readUInt16BE(cmap4 + 6);
    const ends = cmap4 + 14;
    const starts = ends + segX2 + 2;
    const deltas = starts + segX2;
    const offsets = deltas + segX2;
    for (let s = 0; s < segX2; s += 2) {
      if (b.readUInt16BE(ends + s) < code) continue;
      const start = b.readUInt16BE(starts + s);
      if (start > code) return 0;
      const delta = b.readInt16BE(deltas + s);
      const ro = b.readUInt16BE(offsets + s);
      if (ro === 0) return (code + delta) & 0xffff;
      const g = b.readUInt16BE(offsets + s + ro + 2 * (code - start));
      return g === 0 ? 0 : (g + delta) & 0xffff;
    }
    return 0;
  }

  // Simple glyph outlines as contours of {x, y, on}.
  function contours(g) {
    const start = tables.glyf + loca(g);
    if (loca(g) === loca(g + 1)) return [];
    const n = b.readInt16BE(start);
    if (n < 0) throw new Error(`glyph ${g} is composite`);
    const ends = [];
    for (let i = 0; i < n; i++) ends.push(b.readUInt16BE(start + 10 + 2 * i));
    const count = ends[n - 1] + 1;
    let p = start + 10 + 2 * n;
    p += 2 + b.readUInt16BE(p);
    const flags = [];
    while (flags.length < count) {
      const f = b[p++];
      flags.push(f);
      if (f & 8) for (let r = b[p++]; r > 0; r--) flags.push(f);
    }
    const read = (short, same) => {
      const out = [];
      let v = 0;
      for (const f of flags) {
        if (f & short) {
          const d = b[p++];
          v += f & same ? d : -d;
        } else if (!(f & same)) {
          v += b.readInt16BE(p);
          p += 2;
        }
        out.push(v);
      }
      return out;
    };
    const xs = read(2, 16);
    const ys = read(4, 32);
    const result = [];
    let first = 0;
    for (const end of ends) {
      const c = [];
      for (let i = first; i <= end; i++) c.push({ x: xs[i], y: ys[i], on: (flags[i] & 1) === 1 });
      result.push(c);
      first = end + 1;
    }
    return result;
  }

  // SVG path data with y pointing down, scaled by k and moved to (dx, baseline).
  function pathData(contoursList, k, dx, baseline) {
    const X = (x) => +(dx + x * k).toFixed(2);
    const Y = (y) => +(baseline - y * k).toFixed(2);
    let d = "";
    for (const c of contoursList) {
      const pts = [];
      for (let i = 0; i < c.length; i++) {
        const a = c[i];
        const n = c[(i + 1) % c.length];
        pts.push(a);
        if (!a.on && !n.on) pts.push({ x: (a.x + n.x) / 2, y: (a.y + n.y) / 2, on: true });
      }
      const s = pts.findIndex((q) => q.on);
      const seq = pts.slice(s).concat(pts.slice(0, s));
      d += `M${X(seq[0].x)} ${Y(seq[0].y)}`;
      for (let i = 1; i <= seq.length; i++) {
        const q = seq[i % seq.length];
        if (q.on) d += `L${X(q.x)} ${Y(q.y)}`;
        else {
          const e = seq[(i + 1) % seq.length];
          d += `Q${X(q.x)} ${Y(q.y)} ${X(e.x)} ${Y(e.y)}`;
          i++;
        }
      }
      d += "Z";
    }
    return d;
  }

  return {
    unitsPerEm,
    xHeight,
    capHeight,
    glyph(char) {
      const g = glyphIndex(char.codePointAt(0));
      const outline = contours(g);
      const all = outline.flat();
      return {
        advance: advance(g),
        outline,
        box: {
          xMin: Math.min(...all.map((q) => q.x)),
          xMax: Math.max(...all.map((q) => q.x)),
          yMin: Math.min(...all.map((q) => q.y)),
          yMax: Math.max(...all.map((q) => q.y)),
        },
      };
    },
    pathData,
  };
}
