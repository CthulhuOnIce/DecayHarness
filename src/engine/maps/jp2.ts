/**
 * JPEG 2000 scans (the Library of Congress serves Sanborn sheets as .jp2): decoded with OpenJPEG
 * compiled to WebAssembly, the same codec Decaynet's Workbench uses, into raw pixels for sharp.
 */
import { createRequire } from "node:module";

interface Decoder {
  getEncodedBuffer(n: number): Uint8Array;
  getFrameInfo(): { width: number; height: number; bitsPerSample: number; componentCount: number; isSigned: boolean };
  decode(): void;
  getDecodedBuffer(): Uint8Array;
  delete(): void;
}
type Lib = { J2KDecoder: new () => Decoder };

let lib: Promise<Lib> | null = null;
function load(): Promise<Lib> {
  if (lib) return lib;
  const req = createRequire(import.meta.url);
  const factory = req("@cornerstonejs/codec-openjpeg/decodewasmjs") as (o: object) => Promise<Lib>;
  const wasm = req.resolve("@cornerstonejs/codec-openjpeg/decodewasm");
  lib = factory({ locateFile: () => wasm, print: () => {}, printErr: () => {} });
  return lib;
}

/** By its first bytes: the JP2 signature box, or a bare codestream's SOC + SIZ markers. */
export function isJpeg2000(b: Uint8Array): boolean {
  const jp2 = [0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20, 0x0d, 0x0a, 0x87, 0x0a];
  if (b.length >= 12 && jp2.every((x, i) => b[i] === x)) return true;
  return b[0] === 0xff && b[1] === 0x4f && b[2] === 0xff && b[3] === 0x51;
}

/** The whole image as 8-bit RGB (grey and 16-bit scans included). */
export async function decodeJpeg2000(bytes: Uint8Array): Promise<{ data: Buffer; width: number; height: number; channels: 3 }> {
  const m = await load();
  const d = new m.J2KDecoder();
  try {
    d.getEncodedBuffer(bytes.length).set(bytes);
    d.decode();
    const { width, height, bitsPerSample: bits, componentCount: comps, isSigned } = d.getFrameInfo();
    const buf = d.getDecodedBuffer();
    const n = width * height;
    const src = bits > 8 ? new Uint16Array(buf.buffer, buf.byteOffset, n * comps) : buf;
    const shift = Math.max(0, bits - 8);
    const offset = isSigned ? 1 << (bits - 1) : 0;
    const mask = (1 << bits) - 1;
    const v = (i: number) => ((src[i]! + offset) & mask) >> shift;
    const out = Buffer.alloc(n * 3);
    for (let p = 0, s = 0, o = 0; p < n; p++, s += comps, o += 3) {
      if (comps >= 3) {
        out[o] = v(s);
        out[o + 1] = v(s + 1);
        out[o + 2] = v(s + 2);
      } else out[o] = out[o + 1] = out[o + 2] = v(s);
    }
    return { data: out, width, height, channels: 3 };
  } finally {
    d.delete();
  }
}
