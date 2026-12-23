'use strict';

const crypto = require('crypto');
const path = require('path');
const sharp = require('sharp');

const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_REQUEST_BYTES = 50 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 2048;
const VARIANT_WIDTHS = [320, 640, 1280];

const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_VIDEO_TYPES = new Set(['video/mp4']);

function getLimits() {
  const maxFileBytes = Number(process.env.UPLOAD_MAX_FILE_BYTES) || DEFAULT_MAX_FILE_BYTES;
  const maxRequestBytes = Number(process.env.UPLOAD_MAX_REQUEST_BYTES) || DEFAULT_MAX_REQUEST_BYTES;
  return { maxFileBytes, maxRequestBytes };
}

function createUploadError(message, statusCode = 400, code = 'UPLOAD_ERROR') {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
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

function validateUploadedFile(file, options = {}) {
  const { allowVideo = false } = options;
  const { maxFileBytes } = getLimits();

  if (!file || !Buffer.isBuffer(file.buffer)) {
    throw createUploadError('No file provided', 400, 'NO_FILE');
  }

  if (file.buffer.length > maxFileBytes) {
    throw createUploadError(
      `File exceeds maximum size of ${maxFileBytes} bytes`,
      413,
      'FILE_TOO_LARGE'
    );
  }

  const sniffed = sniffMimeType(file.buffer);
  const allowed = allowVideo
    ? new Set([...ALLOWED_IMAGE_TYPES, ...ALLOWED_VIDEO_TYPES])
    : ALLOWED_IMAGE_TYPES;

  if (!sniffed || !allowed.has(sniffed)) {
    throw createUploadError(
      'Unsupported file type. Only JPEG, PNG and WebP images are allowed.',
      415,
      'UNSUPPORTED_MEDIA_TYPE'
    );
  }

  return sniffed;
}

function validateRequestSize(files = []) {
  const { maxRequestBytes } = getLimits();
  const total = files.reduce((sum, f) => sum + (f && f.buffer ? f.buffer.length : 0), 0);
  if (total > maxRequestBytes) {
    throw createUploadError(
      `Request exceeds maximum upload size of ${maxRequestBytes} bytes`,
      413,
      'REQUEST_TOO_LARGE'
    );
  }
}

async function normalizeImage(buffer) {
  const base = sharp(buffer, { failOnError: false })
    .rotate()
    .resize({
      width: MAX_IMAGE_DIMENSION,
      height: MAX_IMAGE_DIMENSION,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .withMetadata({ exif: {} });

  // Re-encode without metadata to strip EXIF/GPS.
  const normalized = await base
    .clone()
    .jpeg({ quality: 85, mozjpeg: true })
    .toBuffer();

  const variants = {};
  for (const width of VARIANT_WIDTHS) {
    const variant = await sharp(buffer, { failOnError: false })
      .rotate()
      .resize({
        width,
        height: MAX_IMAGE_DIMENSION,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .webp({ quality: 80 })
      .toBuffer();
    variants[width] = variant;
  }

  return { normalized, variants };
}

function buildSrcsetObject(urls) {
  const entries = Object.entries(urls)
    .map(([width, url]) => `${url} ${width}w`)
    .join(', ');
  return {
    src: urls[1280] || urls[640] || urls[320] || null,
    srcset: entries,
    sizes: '(max-width: 320px) 320px, (max-width: 640px) 640px, 1280px',
    variants: urls,
  };
}

async function uploadImage(file, options = {}) {
  const { allowVideo = false, prefix = 'uploads' } = options;
  validateUploadedFile(file, { allowVideo });

  const sniffed = sniffMimeType(file.buffer);
  if (sniffed === 'video/mp4') {
    const key = `${prefix}/${crypto.randomUUID()}.mp4`;
    return { key, contentType: sniffed, url: key };
  }

  const { normalized, variants } = await normalizeImage(file.buffer);
  const id = crypto.randomUUID();
  const urls = {};

  for (const width of VARIANT_WIDTHS) {
    const key = `${prefix}/${id}-${width}.webp`;
    urls[width] = key;
  }

  const originalKey = `${prefix}/${id}.jpg`;

  return {
    key: originalKey,
    contentType: 'image/jpeg',
    url: originalKey,
    normalized,
    variants,
    srcset: buildSrcsetObject(urls),
  };
}

module.exports = {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_REQUEST_BYTES,
  MAX_IMAGE_DIMENSION,
  VARIANT_WIDTHS,
  sniffMimeType,
  validateUploadedFile,
  validateRequestSize,
  normalizeImage,
  buildSrcsetObject,
  uploadImage,
  createUploadError,
  getLimits,
};
