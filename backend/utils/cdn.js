'use strict';

const sharp = require('sharp');

const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const ALLOWED_VIDEO_TYPES = ['video/mp4'];
const MAX_DIMENSION = 2048;
const VARIANT_WIDTHS = [320, 640, 1280];

const DEFAULT_LIMITS = {
  maxFileSize: 10 * 1024 * 1024,
  maxVideoSize: 100 * 1024 * 1024,
  maxRequestSize: 50 * 1024 * 1024,
};

function getLimits(overrides = {}) {
  return { ...DEFAULT_LIMITS, ...overrides };
}

function sniffMimeType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }

  // WebP: RIFF....WEBP
  if (
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }

  // MP4: ....ftyp
  if (buffer.toString('ascii', 4, 8) === 'ftyp') {
    return 'video/mp4';
  }

  return null;
}

function createSizeError(message, statusCode = 413) {
  const err = new Error(message);
  err.status = statusCode;
  err.statusCode = statusCode;
  err.code = 'PAYLOAD_TOO_LARGE';
  return err;
}

function validateUpload(buffer, options = {}) {
  const { field = 'image', limits: limitOverrides } = options;
  const limits = getLimits(limitOverrides);
  const isVideoField = field === 'productVideos';

  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    const err = new Error('Uploaded file is empty');
    err.status = 400;
    err.statusCode = 400;
    err.code = 'INVALID_UPLOAD';
    throw err;
  }

  const maxSize = isVideoField ? limits.maxVideoSize : limits.maxFileSize;
  if (buffer.length > maxSize) {
    throw createSizeError(
      `File exceeds maximum allowed size of ${maxSize} bytes`
    );
  }

  const mimeType = sniffMimeType(buffer);
  const allowed = isVideoField ? ALLOWED_VIDEO_TYPES : ALLOWED_IMAGE_TYPES;

  if (!mimeType || !allowed.includes(mimeType)) {
    const err = new Error(
      `Unsupported file type. Allowed: ${allowed.join(', ')}`
    );
    err.status = 415;
    err.statusCode = 415;
    err.code = 'UNSUPPORTED_MEDIA_TYPE';
    throw err;
  }

  return { mimeType, size: buffer.length };
}

function validateRequestSize(totalBytes, options = {}) {
  const limits = getLimits(options.limits);
  if (totalBytes > limits.maxRequestSize) {
    throw createSizeError(
      `Request exceeds maximum allowed size of ${limits.maxRequestSize} bytes`
    );
  }
}

async function normalizeImage(buffer, options = {}) {
  const { limits: limitOverrides } = options;
  const { mimeType } = validateUpload(buffer, {
    field: 'image',
    limits: limitOverrides,
  });

  const base = sharp(buffer, { failOnError: false })
    .rotate()
    .resize({
      width: MAX_DIMENSION,
      height: MAX_DIMENSION,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .withMetadata({ exif: {} });

  // Re-encode without metadata to strip EXIF/GPS.
  const normalizedBuffer = await base
    .clone()
    .jpeg({ quality: 85, mozjpeg: true })
    .toBuffer();

  const metadata = await sharp(normalizedBuffer).metadata();

  const variants = {};
  for (const width of VARIANT_WIDTHS) {
    const variantBuffer = await sharp(normalizedBuffer)
      .resize({ width, withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer();
    variants[width] = variantBuffer;
  }

  const srcset = VARIANT_WIDTHS.map(
    (width) => `${width}w`
  ).join(', ');

  return {
    mimeType,
    width: metadata.width,
    height: metadata.height,
    buffer: normalizedBuffer,
    variants,
    srcset,
  };
}

module.exports = {
  ALLOWED_IMAGE_TYPES,
  ALLOWED_VIDEO_TYPES,
  MAX_DIMENSION,
  VARIANT_WIDTHS,
  DEFAULT_LIMITS,
  getLimits,
  sniffMimeType,
  validateUpload,
  validateRequestSize,
  normalizeImage,
};
