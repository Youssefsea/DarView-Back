import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { validate, rejectEmptyBody } from '../../lib/validate';
import { authenticate } from '../../middleware/auth';
import { serializeUser, serializePublicUser } from '../../lib/serialize';
import { ApiError } from '../../lib/errors';

export const usersRouter = Router();

const patchSchema = z.object({
  name: z.string().min(2).max(80).optional(),
  // International format only, matching the profile form: a number without a country code
  // cannot be dialled from a wa.me link.
  phone: z.string().regex(/^\+[0-9]{7,15}$/).optional(),
  whatsapp: z.string().regex(/^\+[0-9]{7,15}$/).optional(),
  bio: z.string().max(500).optional(),
  avatarUrl: z.string().max(500).optional(),
});

usersRouter.patch('/me', authenticate, validate(patchSchema), rejectEmptyBody, async (req, res, next) => {
  try {
    const input = req.body as z.infer<typeof patchSchema>;
    const user = await prisma.user.update({ where: { id: req.user!.id }, data: input });
    res.json({ user: serializeUser(user) });
  } catch (err) {
    next(err);
  }
});

usersRouter.get('/:id', async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.params.id },
      include: { _count: { select: { properties: { where: { status: 'APPROVED' } } } } },
    });
    if (!user) throw ApiError.notFound('User not found');
    res.json({ user: serializePublicUser(user) });
  } catch (err) {
    next(err);
  }
});
