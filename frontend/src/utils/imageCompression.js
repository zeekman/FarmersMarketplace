export const MAX_EDGE_PX = 2048;
export const QUALITY = 0.8;
export const MAX_BYTES = 1024 * 1024;

export function isImageFile(file) {
  return Boolean(file && typeof file.type === 'string' && file.type.startsWith('image/'));
}

function toBlob(canvas, type, quality) {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

/**
 * Downscales a canvas (or drawable) to MAX_EDGE_PX on its long edge and
 * encodes it as WebP, falling back to JPEG where WebP encoding is unsupported (FE-23).
 */
export async function compressCanvas(source, { maxEdge = MAX_EDGE_PX, quality = QUALITY, maxBytes = MAX_BYTES } = {}) {
  const w = source.width;
  const h = source.height;
  const scale = Math.min(1, maxEdge / Math.max(w, h));
  const out = document.createElement('canvas');
  out.width = Math.round(w * scale);
  out.height = Math.round(h * scale);
  const ctx = out.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, out.width, out.height);

  const encode = async (q) => {
    const webp = await toBlob(out, 'image/webp', q);
    if (webp && webp.type === 'image/webp') return webp;
    return toBlob(out, 'image/jpeg', q);
  };

  // Re-encode at ~0.8 quality, stepping quality down until the blob fits under maxBytes.
  let q = quality;
  let blob = await encode(q);
  while (blob && blob.size > maxBytes && q > 0.4) {
    q = Math.max(0.4, q - 0.1);
    blob = await encode(q);
  }
  return blob;
}

/**
 * Decodes a picked file with EXIF orientation applied, then compresses it.
 * Re-encoding through a canvas drops all metadata, so GPS EXIF is stripped.
 */
export async function compressImage(file) {
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  try {
    const blob = await compressCanvas(bitmap);
    if (!blob) throw new Error('Could not compress image');
    return blob;
  } finally {
    bitmap.close();
  }
}
