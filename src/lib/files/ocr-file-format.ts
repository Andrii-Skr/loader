const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const jpegMagic = Buffer.from([0xff, 0xd8, 0xff]);
const pdfMagic = Buffer.from("%PDF-");

export function getOcrFileFormat(bytes: Uint8Array): "pdf" | "png" | "jpeg" | null {
  const header = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 1024));
  if (header.subarray(0, pngMagic.length).equals(pngMagic)) return "png";
  if (header.subarray(0, jpegMagic.length).equals(jpegMagic)) return "jpeg";
  return header.includes(pdfMagic) ? "pdf" : null;
}
