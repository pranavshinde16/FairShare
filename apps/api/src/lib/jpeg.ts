// Just enough JPEG to check an uploaded bill photo and take its metadata out (docs/plans/
// bill-upload.md). The app re-encodes every photo on the device, which drops metadata already; this
// is the server's second safeguard, before the group sees the photo. Pure: bytes in, bytes out.
//
// A JPEG is a list of segments, each a marker (FF xx) and a 2-byte length that counts itself, up to
// the start of scan (FF DA). After that comes the compressed image itself, copied unchanged.

export type JpegInfo = { width: number; height: number };

const SOI = 0xd8;
const EOI = 0xd9;
const SOS = 0xda;

/**
 * Segments that can say where a photo was taken or by whom, removed by stripMetadata:
 * APP1 (Exif, with GPS, and XMP), APP13 (Photoshop's IPTC) and COM (free-text comments).
 * Kept: APP0 (JFIF), APP2 (the colour profile) and APP14 (Adobe's colour transform, which some
 * decoders need to show the colours right).
 */
const METADATA = new Set([0xe1, 0xed, 0xfe]);

/** Start-of-frame markers, which hold the size: C0–CF except DHT (C4), JPG (C8) and DAC (CC). */
const isStartOfFrame = (marker: number) =>
  marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

/** Markers with no length: RST0–7 and TEM. */
const isStandalone = (marker: number) => (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01;

type Segment = { marker: number; start: number; end: number };

/**
 * The segments before the image data, in order, or null when the bytes aren't a JPEG that reaches
 * its image data. `end` of the SOS segment is where the compressed data begins.
 */
function segments(bytes: Uint8Array): Segment[] | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== SOI) return null;
  const found: Segment[] = [];
  let i = 2;
  while (i < bytes.length) {
    if (bytes[i] !== 0xff) return null;
    const start = i;
    while (bytes[i] === 0xff) i++; // fill bytes
    if (i >= bytes.length) return null;
    const marker = bytes[i++]!;
    if (isStandalone(marker)) continue;
    if (marker === EOI || marker === SOI || marker === 0x00) return null;
    if (i + 2 > bytes.length) return null;
    const length = (bytes[i]! << 8) | bytes[i + 1]!;
    if (length < 2 || i + length > bytes.length) return null;
    const end = i + length;
    found.push({ marker, start, end });
    if (marker === SOS) return found;
    i = end;
  }
  return null;
}

/**
 * The photo's size, or null unless the bytes are a JPEG with a frame header before its image data.
 * Checks the structure, not the compressed data: a damaged image still fails at the AI provider.
 */
export function readJpeg(bytes: Uint8Array): JpegInfo | null {
  const list = segments(bytes);
  const frame = list?.find((s) => isStartOfFrame(s.marker));
  // marker, length (2), precision (1), height (2), width (2)
  if (!frame || frame.end - frame.start < 2 + 2 + 5) return null;
  const at = frame.start + 2 + 2 + 1;
  const height = (bytes[at]! << 8) | bytes[at + 1]!;
  const width = (bytes[at + 2]! << 8) | bytes[at + 3]!;
  // A height of 0 defers it to a later marker (DNL), which nothing we accept writes.
  return width > 0 && height > 0 ? { width, height } : null;
}

/** The same JPEG without the metadata segments above. Throws if the bytes aren't a JPEG. */
export function stripMetadata(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const list = segments(bytes);
  if (!list) throw new Error('Not a JPEG');
  const kept = list.filter((s) => !METADATA.has(s.marker));
  const imageData = list.at(-1)!.end;
  const size = 2 + kept.reduce((n, s) => n + (s.end - s.start), 0) + (bytes.length - imageData);
  const out = new Uint8Array(size);
  out.set([0xff, SOI]);
  let o = 2;
  for (const s of kept) {
    out.set(bytes.subarray(s.start, s.end), o);
    o += s.end - s.start;
  }
  out.set(bytes.subarray(imageData), o);
  return out;
}
