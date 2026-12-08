import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../lib/validate';
import { authenticate } from '../../middleware/auth';
import { avatarUpload, storeUploadedFile, validateUploadedImages } from '../../middleware/upload';
import { ApiError } from '../../lib/errors';

export const uploadsRouter = Router();

const kindSchema = z.object({ kind: z.enum(['avatar']) });

/**
 * POST /uploads?kind=avatar — upload a single image (currently only avatars).
 * Multipart field `file`. The stored bytes are sniffed (magic bytes) so a
 * spoofed mimetype cannot smuggle non-image content into storage.
 * Returns 201 { url }: a Cloudinary secure URL when Cloudinary credentials
 * are set, otherwise the public /uploads/<uuid>.<ext> path.
 * The caller stores the url itself (e.g. PATCH /users/me { avatarUrl }).
 */
uploadsRouter.post(
  '/',
  authenticate,
  validate(kindSchema, 'query'),
  avatarUpload.single('file'),
  async (req, res, next) => {
    try {
      await validateUploadedImages(req);
      const file = req.file;
      if (!file) throw ApiError.validation('No file uploaded (field: file)');
      res.status(201).json({ url: await storeUploadedFile(file) });
    } catch (err) {
      next(err);
    }
  },
);
