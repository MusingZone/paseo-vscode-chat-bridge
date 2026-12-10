import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ImageTransformRequest {
  bytes: Buffer;
  /** Longest output edge in pixels. */
  maxEdge: number;
  /** JPEG quality 1-100. */
  quality: number;
}

/** Returns JPEG bytes, or null when the platform cannot decode/encode this image. */
export type ImageTransformer = (request: ImageTransformRequest) => Promise<Buffer | null>;

const TRANSFORM_TIMEOUT_MS = 20_000;

// GDI+ ships with every Windows install, so no native image dependency is needed.
// EXIF orientation (all 8 values, including mirrored ones) is applied before scaling;
// transparent pixels are flattened onto white.
const WINDOWS_TRANSFORM_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$src = $env:VSC_IMG_SRC
$dst = $env:VSC_IMG_DST
$max = [int]$env:VSC_IMG_MAX
$quality = [long]$env:VSC_IMG_Q
$img = [System.Drawing.Image]::FromFile($src)
try {
  if ($img.PropertyIdList -contains 0x0112) {
    $orientation = [int]$img.GetPropertyItem(0x0112).Value[0]
    switch ($orientation) {
      2 { $img.RotateFlip([System.Drawing.RotateFlipType]::RotateNoneFlipX) }
      3 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate180FlipNone) }
      4 { $img.RotateFlip([System.Drawing.RotateFlipType]::RotateNoneFlipY) }
      5 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate90FlipX) }
      6 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate90FlipNone) }
      7 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate270FlipX) }
      8 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate270FlipNone) }
    }
  }
  $scale = [Math]::Min(1.0, $max / [double][Math]::Max($img.Width, $img.Height))
  $w = [int][Math]::Max(1, [Math]::Round($img.Width * $scale))
  $h = [int][Math]::Max(1, [Math]::Round($img.Height * $scale))
  $bmp = New-Object System.Drawing.Bitmap $w, $h
  try {
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
      $g.Clear([System.Drawing.Color]::White)
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
      $g.DrawImage($img, 0, 0, $w, $h)
    } finally { $g.Dispose() }
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
    $params = New-Object System.Drawing.Imaging.EncoderParameters 1
    $params.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), $quality
    $bmp.Save($dst, $codec, $params)
  } finally { $bmp.Dispose() }
} finally { $img.Dispose() }
`;

const windowsTransformer: ImageTransformer = async ({ bytes, maxEdge, quality }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-img-"));
  const src = path.join(dir, `src-${crypto.randomUUID()}`);
  const dst = path.join(dir, "out.jpg");
  try {
    fs.writeFileSync(src, bytes);
    const ok = await new Promise<boolean>((resolve) => {
      const child = spawn(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-EncodedCommand",
          Buffer.from(WINDOWS_TRANSFORM_SCRIPT, "utf16le").toString("base64"),
        ],
        {
          windowsHide: true,
          stdio: "ignore",
          env: {
            ...process.env,
            VSC_IMG_SRC: src,
            VSC_IMG_DST: dst,
            VSC_IMG_MAX: String(Math.round(maxEdge)),
            VSC_IMG_Q: String(Math.round(quality)),
          },
        },
      );
      const timer = setTimeout(() => {
        child.kill();
        resolve(false);
      }, TRANSFORM_TIMEOUT_MS);
      child.on("error", () => {
        clearTimeout(timer);
        resolve(false);
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        resolve(code === 0);
      });
    });
    if (!ok || !fs.existsSync(dst)) return null;
    const out = fs.readFileSync(dst);
    return out.length >= 3 && out[0] === 0xff && out[1] === 0xd8 ? out : null;
  } catch {
    return null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

let activeTransformer: ImageTransformer | null =
  process.platform === "win32" ? windowsTransformer : null;

/** Test seam: replace (or disable with null) the platform image transformer. Returns the previous one. */
export function setImageTransformer(next: ImageTransformer | null): ImageTransformer | null {
  const previous = activeTransformer;
  activeTransformer = next;
  return previous;
}

export async function transformImage(request: ImageTransformRequest): Promise<Buffer | null> {
  if (!activeTransformer) return null;
  try {
    return await activeTransformer(request);
  } catch {
    return null;
  }
}
