// Center-crop → 256×256 → WebP encoder for avatar uploads. createImageBitmap
// path goes off main thread; HTMLImageElement fallback covers older Safari.

const DEFAULT_QUALITY = 0.85;

export const ACCEPTED_AVATAR_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;

export class UnsupportedImageError extends Error {
  constructor(actual: string) {
    super(`Unsupported image type: ${actual || "unknown"}`);
    this.name = "UnsupportedImageError";
  }
}

export async function resizeToSquareWebP(file: File | Blob, size = 256, quality = DEFAULT_QUALITY): Promise<Blob> {
  if (file.type && !(ACCEPTED_AVATAR_TYPES as readonly string[]).includes(file.type)) {
    throw new UnsupportedImageError(file.type);
  }

  const bitmap = await loadBitmap(file);
  try {
    const sourceSize = Math.min(bitmap.width, bitmap.height);
    const sx = (bitmap.width - sourceSize) / 2;
    const sy = (bitmap.height - sourceSize) / 2;

    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas_2d_unavailable");

    ctx.drawImage(bitmap, sx, sy, sourceSize, sourceSize, 0, 0, size, size);

    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (blob) => {
          if (!blob) reject(new Error("canvas_to_blob_failed"));
          else resolve(blob);
        },
        "image/webp",
        quality,
      );
    });
  } finally {
    if ("close" in bitmap && typeof bitmap.close === "function") bitmap.close();
  }
}

async function loadBitmap(file: File | Blob): Promise<ImageBitmap | HTMLImageElement> {
  if (typeof createImageBitmap === "function") {
    // `imageOrientation: "from-image"` honors EXIF — without it, iPhone
    // portrait photos draw sideways into the canvas.
    return await createImageBitmap(file, { imageOrientation: "from-image" });
  }
  return await new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("image_load_failed"));
    };
    img.src = url;
  });
}

// ── Team logo ──────────────────────────────────────────────────────────────
// A logo must not lose its edges or its shape, so it is scaled (never cropped
// or padded) until its longest side is 256 px: a wide wordmark stays wide and
// stays readable in the header. SVG is accepted here but only ever
// *rasterized*: it is decoded through an <img>, where scripts and external
// loads never run, drawn onto a canvas, and re-encoded. The server stores and
// serves only that raster, so no SVG markup is ever uploaded or rendered from
// our origin.

export const ACCEPTED_TEAM_LOGO_TYPES = ["image/png", "image/jpeg", "image/webp", "image/svg+xml"] as const;
/** The longest side of the encoded logo, in px. */
export const TEAM_LOGO_SIZE = 256;
/** Mirrors `MAX_TEAM_LOGO_BYTES` on the worker; the source file may be larger, the encoded upload may not. */
export const MAX_TEAM_LOGO_UPLOAD_BYTES = 1_000_000;
/** Decoding a larger photo can run an iOS web view out of memory before we ever scale it down. */
export const MAX_TEAM_LOGO_SOURCE_BYTES = 20 * 1024 * 1024;
/**
 * What the canvas may hand back. Chromium and Firefox encode the requested
 * WebP; WebKit (every Safari and the iOS app) ignores the type and encodes PNG.
 * The worker accepts exactly these two.
 */
const TEAM_LOGO_ENCODED_TYPES = ["image/webp", "image/png"] as const;

export class TeamLogoSourceTooLargeError extends Error {
  constructor() {
    super("Team logo source image is too large");
    this.name = "TeamLogoSourceTooLargeError";
  }
}

export interface ContainRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The size a `width`×`height` image is encoded at: scaled, keeping its aspect
 * ratio, until the longest side is `longest`. A source with no intrinsic size
 * (an SVG without width/height) becomes a `longest`-sized square.
 */
export function fitLongestSide(width: number, height: number, longest: number): { width: number; height: number } {
  if (!(width > 0) || !(height > 0)) return { width: longest, height: longest };
  const scale = longest / Math.max(width, height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** Where a `width`×`height` image lands when fitted, centered, inside a `size`×`size` square (the favicon). */
export function containInSquare(width: number, height: number, size: number): ContainRect {
  const fitted = fitLongestSide(width, height, size);
  return {
    x: Math.round((size - fitted.width) / 2),
    y: Math.round((size - fitted.height) / 2),
    width: fitted.width,
    height: fitted.height,
  };
}

/** Scale a team logo to `size` px on its longest side and encode it as WebP (PNG on WebKit). */
export async function fitTeamLogo(file: File | Blob, size = TEAM_LOGO_SIZE, quality = DEFAULT_QUALITY): Promise<Blob> {
  if (!(ACCEPTED_TEAM_LOGO_TYPES as readonly string[]).includes(file.type)) {
    throw new UnsupportedImageError(file.type);
  }
  if (file.size > MAX_TEAM_LOGO_SOURCE_BYTES) throw new TeamLogoSourceTooLargeError();
  const isSvg = file.type === "image/svg+xml";
  const source = isSvg ? await loadImageElement(file) : await loadBitmap(file);
  try {
    const sourceWidth = "naturalWidth" in source ? source.naturalWidth : source.width;
    const sourceHeight = "naturalHeight" in source ? source.naturalHeight : source.height;
    const { width, height } = fitLongestSide(sourceWidth, sourceHeight, size);

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas_2d_unavailable");
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(source, 0, 0, width, height);

    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (out) => {
          if (!out) reject(new Error("canvas_to_blob_failed"));
          else resolve(out);
        },
        "image/webp",
        quality,
      );
    });
    if (!(TEAM_LOGO_ENCODED_TYPES as readonly string[]).includes(blob.type)) throw new UnsupportedImageError(blob.type);
    return blob;
  } finally {
    if ("close" in source && typeof source.close === "function") source.close();
  }
}

function loadImageElement(file: File | Blob): Promise<HTMLImageElement> {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("image_load_failed"));
    };
    img.src = url;
  });
}
