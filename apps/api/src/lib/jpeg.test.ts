// Fixtures (src/lib/fixtures), made with Pillow:
// - metadata.jpg, 48 × 32: Exif with a camera make and GPS position (12°58'19.5" N 77°35'40.2" E),
//   XMP with the same position, Photoshop IPTC naming a city, a comment, and an sRGB colour profile.
// - progressive.jpg, 40 × 24: a progressive JPEG (SOF2) with no metadata.
// The receipt the end-to-end tests use (e2e/fixtures/receipts/thalassa.jpg) is a real browser render.

import fc from 'fast-check';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readJpeg, stripMetadata } from './jpeg';

const fixture = (path: string) => new Uint8Array(readFileSync(new URL(path, import.meta.url)));
const metadata = fixture('./fixtures/metadata.jpg');
const progressive = fixture('./fixtures/progressive.jpg');
const receipt = fixture('../../../../e2e/fixtures/receipts/thalassa.jpg');

const text = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1');

/** Where the compressed image starts: just past the start-of-scan segment. */
function imageData(bytes: Uint8Array): Uint8Array {
  const sos = text(bytes).indexOf('\xff\xda');
  return bytes.subarray(sos + 2 + ((bytes[sos + 2]! << 8) | bytes[sos + 3]!));
}

describe('readJpeg', () => {
  it('reads the size from the frame header, baseline or progressive', () => {
    expect(readJpeg(metadata)).toEqual({ width: 48, height: 32 });
    expect(readJpeg(progressive)).toEqual({ width: 40, height: 24 });
    expect(readJpeg(receipt)).toEqual({ width: 980, height: 1568 });
  });

  it('refuses anything that isn’t a JPEG reaching its image data', () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const sos = text(metadata).indexOf('\xff\xda');
    const sof = text(metadata).indexOf('\xff\xc0');
    const withoutFrame = new Uint8Array([
      ...metadata.subarray(0, sof),
      ...metadata.subarray(sof + 2 + 17), // the 17-byte frame header, gone
    ]);
    const zeroHeight = metadata.slice();
    zeroHeight[sof + 5] = 0;
    zeroHeight[sof + 6] = 0;
    const badLength = metadata.slice();
    badLength[4] = 0;
    badLength[5] = 1; // APP0 claiming a length of 1
    for (const bytes of [
      new Uint8Array(),
      png,
      new Uint8Array([0xff, 0xd8]),
      new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), // start, then end, nothing between
      metadata.subarray(0, 100), // cut mid-segment
      metadata.subarray(0, sos), // never reaches the image data
      withoutFrame,
      zeroHeight,
      badLength,
    ]) {
      expect(readJpeg(bytes)).toBeNull();
    }
  });

  it('never throws, whatever the bytes', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 300 }), (bytes) => {
        readJpeg(bytes);
        readJpeg(new Uint8Array([0xff, 0xd8, ...bytes]));
      }),
    );
    // Every truncation and every single-byte corruption of a real photo.
    fc.assert(
      fc.property(
        fc.nat({ max: metadata.length }),
        fc.nat({ max: metadata.length - 1 }),
        fc.integer({ min: 0, max: 255 }),
        (cut, at, value) => {
          readJpeg(metadata.subarray(0, cut));
          const changed = metadata.slice();
          changed[at] = value;
          const info = readJpeg(changed);
          if (info) expect(readJpeg(stripMetadata(changed))).toEqual(info);
        },
      ),
    );
  });
});

describe('stripMetadata', () => {
  const stripped = stripMetadata(metadata);

  it('takes out Exif and its GPS position, XMP, IPTC and comments', () => {
    const before = text(metadata);
    const after = text(stripped);
    for (const trace of ['Exif\0\0', 'FairShareTestPhone', 'xap/1.0', 'GPSLatitude']) {
      expect(before).toContain(trace);
      expect(after).not.toContain(trace);
    }
    for (const trace of ['Photoshop 3.0', 'Bengaluru', 'Taken at', 'Asha']) {
      expect(before).toContain(trace);
      expect(after).not.toContain(trace);
    }
  });

  it('keeps the colour profile, the size and the image itself, byte for byte', () => {
    expect(text(stripped)).toContain('JFIF');
    expect(text(stripped)).toContain('ICC_PROFILE');
    expect(readJpeg(stripped)).toEqual({ width: 48, height: 32 });
    expect(imageData(stripped)).toEqual(imageData(metadata));
    expect(stripped.length).toBeLessThan(metadata.length);
  });

  it('changes nothing in a photo without metadata, and is idempotent', () => {
    expect(stripMetadata(progressive)).toEqual(progressive);
    expect(stripMetadata(receipt)).toEqual(receipt);
    expect(stripMetadata(stripped)).toEqual(stripped);
  });

  it('throws on bytes that aren’t a JPEG', () => {
    expect(() => stripMetadata(new Uint8Array([1, 2, 3, 4]))).toThrow('Not a JPEG');
  });
});
