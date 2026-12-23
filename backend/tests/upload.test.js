'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

const {
  sniffFileType,
  normalizeImage,
  generateResponsiveVariants,
  MAX_IMAGE_DIMENSION,
  RESPONSIVE_WIDTHS,
} = require('../middleware/upload');

describe('upload image validation and normalization', () => {
  let tmpDir;
  let gpsFixturePath;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-test-'));
    gpsFixturePath = path.join(tmpDir, 'gps-fixture.jpg');

    // Build a JPEG fixture that carries GPS EXIF metadata.
    await sharp({
      create: {
        width: 64,
        height: 64,
        channels: 3,
        background: { r: 120, g: 180, b: 90 },
      },
    })
      .jpeg()
      .withMetadata({
        exif: {
          IFD0: {
            Make: 'TestCam',
            Model: 'GPS-1',
          },
          GPS: {
            GPSLatitudeRef: 'N',
            GPSLatitude: '1/1 30/1 0/1',
            GPSLongitudeRef: 'E',
            GPSLongitude: '2/1 15/1 0/1',
          },
        },
      })
      .toFile(gpsFixturePath);
  });

  afterAll(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('sniffs JPEG by magic bytes regardless of extension', async () => {
    const disguised = path.join(tmpDir, 'photo.png');
    fs.copyFileSync(gpsFixturePath, disguised);

    const type = await sniffFileType(disguised);
    expect(type).toBe('image/jpeg');
  });

  test('rejects unsupported file types', async () => {
    const textFile = path.join(tmpDir, 'notes.jpg');
    fs.writeFileSync(textFile, 'this is not an image');

    await expect(sniffFileType(textFile)).rejects.toThrow(/unsupported/i);
  });

  test('strips GPS EXIF metadata when normalizing', async () => {
    const before = await sharp(gpsFixturePath).metadata();
    expect(before.exif).toBeDefined();

    const outputPath = path.join(tmpDir, 'normalized.jpg');
    await normalizeImage(gpsFixturePath, outputPath);

    const after = await sharp(outputPath).metadata();
    expect(after.exif).toBeUndefined();
    expect(after.width).toBeLessThanOrEqual(MAX_IMAGE_DIMENSION);
    expect(after.height).toBeLessThanOrEqual(MAX_IMAGE_DIMENSION);
  });

  test('generates 320/640/1280 WebP variants and srcset-ready object', async () => {
    const result = await generateResponsiveVariants(gpsFixturePath, tmpDir);

    expect(RESPONSIVE_WIDTHS).toEqual([320, 640, 1280]);
    expect(result).toHaveProperty('srcset');
    expect(result).toHaveProperty('variants');

    for (const width of RESPONSIVE_WIDTHS) {
      const variant = result.variants[width];
      expect(variant).toBeDefined();
      expect(fs.existsSync(variant.path)).toBe(true);

      const meta = await sharp(variant.path).metadata();
      expect(meta.format).toBe('webp');
      expect(meta.width).toBeLessThanOrEqual(width);
      expect(meta.exif).toBeUndefined();
    }

    expect(result.srcset).toContain('320w');
    expect(result.srcset).toContain('640w');
    expect(result.srcset).toContain('1280w');
  });
});
