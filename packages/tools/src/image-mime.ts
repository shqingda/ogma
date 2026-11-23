/** PNG, JPEG, GIF or WebP by content, never by file name; undefined for anything else. */
export function imageMime(bytes: Buffer): string | undefined {
  // Verify format framing before forwarding bytes. The provider owns image
  // decoding; these checks are not a claim that every pixel stream is valid.
  if (
    bytes.length >= 33 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  ) {
    if (
      bytes.readUInt32BE(8) !== 13 ||
      bytes.toString("ascii", 12, 16) !== "IHDR" ||
      !bytes.readUInt32BE(16) ||
      !bytes.readUInt32BE(20)
    )
      return;
    let offset = 8;
    while (offset + 12 <= bytes.length) {
      const length = bytes.readUInt32BE(offset);
      if (length > bytes.length - offset - 12) return;
      if (bytes.toString("ascii", offset + 4, offset + 8) === "IEND")
        return length === 0 && offset + 12 === bytes.length
          ? "image/png"
          : undefined;
      offset += length + 12;
    }
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff &&
    bytes.at(-2) === 0xff &&
    bytes.at(-1) === 0xd9
  )
    return "image/jpeg";
  if (
    bytes.length >= 14 &&
    /^(GIF87a|GIF89a)$/.test(bytes.toString("ascii", 0, 6)) &&
    bytes.readUInt16LE(6) &&
    bytes.readUInt16LE(8) &&
    bytes.at(-1) === 0x3b
  )
    return "image/gif";
  if (
    bytes.length >= 20 &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.readUInt32LE(4) === bytes.length - 8 &&
    bytes.toString("ascii", 8, 12) === "WEBP" &&
    ["VP8 ", "VP8L", "VP8X"].includes(bytes.toString("ascii", 12, 16))
  )
    return "image/webp";
}
