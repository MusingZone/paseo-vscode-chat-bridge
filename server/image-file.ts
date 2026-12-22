export type ImageMime =
  | "image/png"
  | "image/jpeg"
  | "image/webp"
  | "image/gif"
  | "image/bmp"
  | "image/heic";

const IMAGE_MIMES: Readonly<Record<string, ImageMime>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  heic: "image/heic",
  heif: "image/heic",
};

export function imageMimeFromExtension(rawExtension: string): ImageMime | null {
  const extension = rawExtension.replace(/^\./, "").toLowerCase();
  return IMAGE_MIMES[extension] ?? null;
}

export function matchesImageSignature(bytes: Buffer, mimeType: ImageMime | string): boolean {
  switch (mimeType) {
    case "image/png":
      return (
        bytes.length >= 8 &&
        bytes[0] === 0x89 &&
        bytes.subarray(1, 4).toString("ascii") === "PNG" &&
        bytes[4] === 0x0d &&
        bytes[5] === 0x0a &&
        bytes[6] === 0x1a &&
        bytes[7] === 0x0a
      );
    case "image/jpeg":
      return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case "image/gif": {
      const head = bytes.subarray(0, 6).toString("ascii");
      return head === "GIF87a" || head === "GIF89a";
    }
    case "image/webp":
      return (
        bytes.length >= 12 &&
        bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
        bytes.subarray(8, 12).toString("ascii") === "WEBP"
      );
    case "image/bmp":
      return bytes.length >= 2 && bytes.subarray(0, 2).toString("ascii") === "BM";
    case "image/heic": {
      if (bytes.length < 12 || bytes.subarray(4, 8).toString("ascii") !== "ftyp") {
        return false;
      }
      const compatibleBrands = new Set(["heic", "heix", "hevc", "hevx", "mif1", "msf1"]);
      const brandLimit = Math.min(bytes.length, 64);
      for (let offset = 8; offset + 4 <= brandLimit; offset += 4) {
        if (compatibleBrands.has(bytes.subarray(offset, offset + 4).toString("ascii"))) {
          return true;
        }
      }
      return false;
    }
    default:
      return false;
  }
}

/** Reads pixel dimensions from the image header; null when the format is not understood. */
export function readImageDimensions(
  bytes: Buffer,
  mimeType: ImageMime | string,
): { width: number; height: number } | null {
  try {
    if (mimeType === "image/png" && bytes.length >= 24) {
      return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    }
    if (mimeType === "image/gif" && bytes.length >= 10) {
      return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
    }
    if (mimeType === "image/bmp" && bytes.length >= 26) {
      return { width: Math.abs(bytes.readInt32LE(18)), height: Math.abs(bytes.readInt32LE(22)) };
    }
    if (mimeType === "image/jpeg") {
      let offset = 2;
      while (offset + 9 < bytes.length) {
        if (bytes[offset] !== 0xff) return null;
        const marker = bytes[offset + 1];
        if (marker === 0xff) {
          offset += 1;
          continue;
        }
        const length = bytes.readUInt16BE(offset + 2);
        const isSof =
          marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
        if (isSof) {
          return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
        }
        if (length < 2) return null;
        offset += 2 + length;
      }
      return null;
    }
    if (mimeType === "image/webp" && bytes.length >= 30) {
      const chunk = bytes.subarray(12, 16).toString("ascii");
      if (chunk === "VP8X") {
        return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) };
      }
      if (chunk === "VP8 ") {
        return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
      }
      if (chunk === "VP8L") {
        const bits = bytes.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
    }
  } catch {
    return null;
  }
  return null;
}
