'use strict';

const multer = require('multer');
const sharp = require('sharp');
const crypto = require('crypto');

const DEFAULT_MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
const DEFAULT_MAX_REQUEST_SIZE = 50 * 1024 * 1024; // 50MB
const DEFAULT_VIDEO_MAX_FILE_SIZE = 100 * 1024 * 1024; // 100MB
const MAX_DIMENSION = 2048;
const VARIANT_WIDTHS = [320, 640, 1280];

const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const ALLOWED_VIDEO_TYPES = ['video/mp4'];

function getLimits() {
  return {
    maxFileSize: Number(process.env.UPLOAD_MAX_FILE_SIZE) || DEFAULT_MAX_FILE_SIZE,
    maxRequestSize: Number(process.env.UPLOAD_MAX_REQUEST_SIZE) || DEFAULT_MAX_REQUEST_SIZE,
    videoMaxFileSize: Number(process.env.UPLOAD_VIDEO_MAX_FILE_SIZE) || DEFAULT_VIDEO_MAX_FILE_SIZE,
  };
}

function errorEnvelope(code, message, status) {
  return {
    error: {
      code,
      message,
      status,
    },
  };
}

function sniffMagicBytes(buffer) {
  if (!buffer || buffer.length < 12) return null;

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

function isProductVideoField(fieldname) {
  return fieldname === 'productVideos' || fieldname === 'productVideo';
}

function createUploadMiddleware(options = {}) {
  const limits = getLimits();
  const maxFileSize = options.maxFileSize || limits.maxFileSize;
  const maxRequestSize = options.maxRequestSize || limits.maxRequestSize;
  const videoMaxFileSize = options.videoMaxFileSize || limits.videoMaxFileSize;

  const storage = multer.memoryStorage();

  const upload = multer({
    storage,
    limits: {
      fileSize: Math.max(maxFileSize, videoMaxFileSize),
      files: options.maxFiles || 10,
    },
    fileFilter: (req, file, cb) => {
      const allowed = isProductVideoField(file.fieldname)
        ? ALLOWED_VIDEO_TYPES
        : ALLOWED_IMAGE_TYPES;

      if (!allowed.includes(file.mimetype)) {
        const err = new Error('Unsupported file type');
        err.code = 'UNSUPPORTED_MEDIA_TYPE';
        err.status = 415;
        return cb(err);
      }
      cb(null, true);
    },
  });

  return function uploadMiddleware(req, res, next) {
    const contentLength = Number(req.headers['content-length']) || 0;
    if (contentLength > maxRequestSize) {
      return res
        .status(413)
        .json(errorEnvelope('PAYLOAD_TOO_LARGE', 'Request exceeds maximum allowed size', 413));
    }

    upload.any()(req, res, (err) => {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res
            .status(413)
            .json(errorEnvelope('PAYLOAD_TOO_LARGE', 'File exceeds maximum allowed size', 413));
        }
        if (err.code === 'UNSUPPORTED_MEDIA_TYPE') {
          return res
            .status(415)
            .json(errorEnvelope('UNSUPPORTED_MEDIA_TYPE', err.message, 415));
        }
        return next(err);
      }

      const files = req.files || [];
      let totalSize = 0;

      for (const file of files) {
        totalSize += file.size || 0;
        const isVideo = isProductVideoField(file.fieldname);
        const fileLimit = isVideo ? videoMaxFileSize : maxFileSize;

        if (file.size > fileLimit) {
          return res
            .status(413)
            .json(errorEnvelope('PAYLOAD_TOO_LARGE', 'File exceeds maximum allowed size', 413));
        }

        const sniffed = sniffMagicBytes(file.buffer);
        const allowed = isVideo ? ALLOWED_VIDEO_TYPES : ALLOWED_IMAGE_TYPES;

        if (!sniffed || !allowed.includes(sniffed)) {
          return res
            .status(415)
            .json(errorEnvelope('UNSUPPORTED_MEDIA_TYPE', 'File content type is not allowed', 415));
        }

        file.detectedMimeType = sniffed;
      }

      if (totalSize > maxRequestSize) {
        return res
          .status(413)
          .json(errorEnvelope('PAYLOAD_TOO_LARGE', 'Request exceeds maximum allowed size', 413));
      }

      next();
    });
  };
}

async function normalizeImage(buffer) {
  const id = crypto.randomBytes(8).toString('hex');

  const base = sharp(buffer, { failOnError: false })
    .rotate()
    .resize({
      width: MAX_DIMENSION,
      height: MAX_DIMENSION,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .withMetadata({ orientation: undefined });

  const normalizedBuffer = await base.clone().jpeg({ quality: 85 }).toBuffer();

  const variants = {};
  for (const width of VARIANT_WIDTHS) {
    const variantBuffer = await sharp(normalizedBuffer)
      .resize({ width, withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer();

    variants[width] = {
      buffer: variantBuffer,
      contentType: 'image/webp',
      filename: `${id}-${width}.webp`,
    };
  }

  const srcset = VARIANT_WIDTHS.map(
    (width) => `${variants[width].filename} ${width}w`
  ).join(', ');

  return {
    id,
    buffer: normalizedBuffer,
    contentType: 'image/jpeg',
    filename: `${id}.jpg`,
    variants,
    srcset,
  };
}

async function processUploadedFiles(req) {
  const files = req.files || [];
  const processed = [];

  for (const file of files) {
    if (isProductVideoField(file.fieldname)) {
      processed.push({
        fieldname: file.fieldname,
        originalname: file.originalname,
        contentType: file.detectedMimeType || file.mimetype,
        buffer: file.buffer,
        size: file.size,
      });
      continue;
    }

    const normalized = await normalizeImage(file.buffer);
    processed.push({
      fieldname: file.fieldname,
      originalname: file.originalname,
      contentType: normalized.contentType,
      buffer: normalized.buffer,
      size: normalized.buffer.length,
      variants: normalized.variants,
      srcset: normalized.srcset,
    });
  }

  req.processedFiles = processed;
  return processed;
}

module.exports = {
  createUploadMiddleware,
  normalizeImage,
  processUploadedFiles,
  sniffMagicBytes,
  getLimits,
  MAX_DIMENSION,
  VARIANT_WIDTHS,
};
