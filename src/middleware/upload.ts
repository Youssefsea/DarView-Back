import multer from 'multer';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { v2 as cloudinary } from 'cloudinary';
import type { UploadApiResponse } from 'cloudinary';
import { config } from '../config';
import { ApiError } from '../lib/errors';

const uploadDir = path.resolve(process.cwd(), config.uploads.dir);
try {
  fs.mkdirSync(uploadDir, { recursive: true });
} catch {
  // Read-only filesystem (Vercel without Cloudinary): disk staging is unavailable.
  // Uploads never touch disk when Cloudinary is configured, so boot must
  // not fail here; a disk write then fails per-request with a clear error.
}

export const UPLOAD_DIR = uploadDir;

/**
 * Cloudinary storage is active when credentials are configured: either a
 * CLOUDINARY_URL, or a cloud name (CLOUDINARY_CLOUD_NAME, falling back to
 * CLOUDINARY_NAME) plus API key and secret. Without them uploads stay on
 * local disk (dev) or /tmp (Vercel — ephemeral, see README).
 */
export function isCloudinaryEnabled(): boolean {
  const c = config.uploads.cloudinary;
  return Boolean(c.url || (c.cloudName && c.apiKey && c.apiSecret));
}

let cloudinaryConfigured = false;

/** Parse a cloudinary://key:secret@cloud URL into its three parts. */
function parseCloudinaryUrl(url: string): { cloudName: string; apiKey: string; apiSecret: string } | null {
  const m = url.match(/^cloudinary:\/\/([^:]+):([^@]+)@(.+)$/);
  return m ? { apiKey: m[1], apiSecret: m[2], cloudName: m[3] } : null;
}

/** Configure the Cloudinary SDK once, from env (called lazily on first cloud upload). */
function configureCloudinary(): void {
  if (cloudinaryConfigured) return;
  const c = config.uploads.cloudinary;
  const parts = c.url ? parseCloudinaryUrl(c.url) : null;
  if (parts) {
    cloudinary.config({ cloud_name: parts.cloudName, api_key: parts.apiKey, api_secret: parts.apiSecret });
  } else {
    cloudinary.config({ cloud_name: c.cloudName, api_key: c.apiKey, api_secret: c.apiSecret });
  }
  cloudinaryConfigured = true;
}

const IMAGE_MIME: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
};

/**
 * Multer always buffers in memory, never on disk: on Vercel the filesystem
 * is read-only except /tmp, and a staged file would not survive the next
 * invocation anyway. The file is persisted only by storeUploadedFile(),
 * after validation — so a rejected upload never leaves anything behind.
 */
const storage = multer.memoryStorage();

function imageOnly(_req: Express.Request, file: Express.Multer.File, cb: multer.FileFilterCallback) {
  if (!IMAGE_MIME[file.mimetype]) {
    return cb(new ApiError('UNSUPPORTED_MEDIA_TYPE', 'Only JPEG, PNG and WebP images are accepted'));
  }
  cb(null, true);
}

/** Sniff the real image format from magic bytes. Returns '.jpg' | '.png' | '.webp' | null. */
export function sniffImageExt(head: Buffer): string | null {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return '.jpg';
  if (
    head.length >= 8 &&
    head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 &&
    head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a
  ) {
    return '.png';
  }
  if (
    head.length >= 12 &&
    head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return '.webp';
  }
  return null;
}

/**
 * Post-multer validation: the mimetype header is client-supplied and can be
 * spoofed, so verify the buffered bytes are really an image. Nothing has
 * been written anywhere yet, so a bad file leaves nothing to clean up.
 */
export async function validateUploadedImages(req: Express.Request): Promise<void> {
  const files: Express.Multer.File[] = [];
  if (req.file) files.push(req.file);
  if (Array.isArray(req.files)) files.push(...req.files);
  for (const f of files) {
    if (!sniffImageExt(f.buffer.subarray(0, 12))) {
      throw new ApiError('UNSUPPORTED_MEDIA_TYPE', 'File content is not a valid JPEG, PNG or WebP image');
    }
  }
}

/** Upload a buffer to Cloudinary (folder `darview`, random public ID). */
function uploadBufferToCloudinary(buffer: Buffer, publicId: string, format: string): Promise<UploadApiResponse> {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: 'darview',
        public_id: publicId,
        ...(format ? { format } : {}),
        resource_type: 'image',
      },
      (err, result) => (err ? reject(err) : resolve(result as UploadApiResponse)),
    );
    stream.end(buffer);
  });
}

/**
 * Persist a validated in-memory upload and return its public URL.
 * Cloudinary mode: the secure Cloudinary URL (persistent). Disk mode: a file
 * under /uploads, served at /uploads/<name>. The stored name is always a
 * fresh random UUID with the extension sniffed from the real content.
 */
export async function storeUploadedFile(file: Express.Multer.File): Promise<string> {
  const ext = sniffImageExt(file.buffer.subarray(0, 12)) ?? IMAGE_MIME[file.mimetype] ?? '';
  const publicId = crypto.randomUUID();
  if (isCloudinaryEnabled()) {
    configureCloudinary();
    const result = await uploadBufferToCloudinary(file.buffer, publicId, ext.replace(/^\./, ''));
    return result.secure_url;
  }
  const filename = `${publicId}${ext}`;
  await fs.promises.writeFile(path.join(uploadDir, filename), file.buffer);
  return publicUrl(filename);
}

/**
 * Extract the public ID from a Cloudinary delivery URL:
 * https://res.cloudinary.com/<cloud>/image/upload/v123/darview/<id>.png
 * -> darview/<id>. Returns null when the URL is not a Cloudinary URL.
 */
export function cloudinaryPublicId(url: string): string | null {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return null;
  }
  const marker = '/image/upload/';
  const idx = pathname.indexOf(marker);
  if (idx === -1) return null;
  let rest = pathname.slice(idx + marker.length);
  rest = rest.replace(/^v\d+\//, ''); // version segment
  rest = rest.replace(/\.[^.]+$/, ''); // extension
  return rest || null;
}

/**
 * Delete a previously stored file: a Cloudinary URL goes through the
 * Cloudinary API, a local /uploads/<name> path is removed from disk.
 * A missing file is a no-op — deletion must never fail a request.
 */
export async function deleteStoredFile(url: string): Promise<void> {
  if (isCloudinaryEnabled() && /^https?:\/\//.test(url)) {
    const publicId = cloudinaryPublicId(url);
    if (publicId) {
      configureCloudinary();
      await cloudinary.uploader.destroy(publicId, { resource_type: 'image' }).catch(() => {});
    }
    return;
  }
  await fs.promises.rm(path.join(uploadDir, path.basename(url)), { force: true }).catch(() => {});
}

export const imageUpload = multer({
  storage,
  fileFilter: imageOnly,
  limits: { fileSize: config.uploads.maxImageMb * 1024 * 1024, files: 10 },
});

export const panoramaUpload = multer({
  storage,
  fileFilter: imageOnly,
  limits: { fileSize: config.uploads.maxPanoramaMb * 1024 * 1024, files: 1 },
});

export const avatarUpload = multer({
  storage,
  fileFilter: imageOnly,
  limits: { fileSize: config.uploads.maxImageMb * 1024 * 1024, files: 1 },
});

/** Public URL path for a stored filename. Files are served at /uploads/<name>. */
export function publicUrl(filename: string): string {
  return `/uploads/${filename}`;
}
