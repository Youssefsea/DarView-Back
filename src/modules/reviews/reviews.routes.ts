import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { validate } from '../../lib/validate';
import { authenticate } from '../../middleware/auth';
import { serializeReview } from '../../lib/serialize';
import { sendNewReviewEmail } from '../email/email.service';
import { ApiError } from '../../lib/errors';

export const reviewsRouter = Router();

const reviewSchema = z.object({
  rating: z.number().int().min(1).max(5),
  comment: z.string().max(1000).optional(),
});

/** Recompute the denormalized ratingAvg/ratingCount on the property. */
export async function syncPropertyRating(propertyId: string) {
  const agg = await prisma.review.aggregate({
    where: { propertyId },
    _avg: { rating: true },
    _count: { rating: true },
  });
  await prisma.property.update({
    where: { id: propertyId },
    data: {
      ratingAvg: Math.round((agg._avg.rating ?? 0) * 10) / 10,
      ratingCount: agg._count.rating,
    },
  });
}

/** POST /properties/:id/reviews */
reviewsRouter.post('/properties/:id/reviews', authenticate, validate(reviewSchema), async (req, res, next) => {
  try {
    const property = await prisma.property.findUnique({ where: { id: req.params.id } });
    if (!property || property.status !== 'APPROVED') throw ApiError.notFound('Property not found');
    const { rating, comment } = req.body as z.infer<typeof reviewSchema>;
    // An owner rating their own listing is not a review, it is a rating boost on a public number.
    if (property.ownerId === req.user!.id) throw ApiError.forbidden('You cannot review your own listing');
    const existing = await prisma.review.findUnique({
      where: { userId_propertyId: { userId: req.user!.id, propertyId: property.id } },
    });
    if (existing) throw ApiError.conflict('You already reviewed this property');
    const review = await prisma.review.create({
      data: { userId: req.user!.id, propertyId: property.id, rating, comment: comment ?? null },
      include: { user: { include: { _count: { select: { properties: { where: { status: 'APPROVED' } } } } } } },
    });
    await syncPropertyRating(property.id);
    await prisma.notification.create({
      data: {
        userId: property.ownerId,
        type: 'NEW_REVIEW',
        titleAr: 'تقييم جديد على إعلانك',
        titleEn: 'New review on your listing',
        bodyAr: `حصل "${property.titleAr}" على تقييم ${rating}/5.`,
        bodyEn: `"${property.titleEn}" received a ${rating}/5 review.`,
        data: { propertyId: property.id },
      },
    });
    // Email is best-effort (logged + skipped when no provider is configured).
    const owner = await prisma.user.findUnique({ where: { id: property.ownerId } });
    if (owner) {
      await sendNewReviewEmail({
        ownerName: owner.name,
        ownerEmail: owner.email,
        titleAr: property.titleAr,
        titleEn: property.titleEn,
        propertyId: property.id,
        reviewerName: review.user.name,
        rating,
        comment: comment ?? null,
      });
    }
    res.status(201).json({ review: serializeReview(review) });
  } catch (err) {
    next(err);
  }
});

/** DELETE /reviews/:id — author or ADMIN */
reviewsRouter.delete('/reviews/:id', authenticate, async (req, res, next) => {
  try {
    const review = await prisma.review.findUnique({ where: { id: req.params.id } });
    if (!review) throw ApiError.notFound('Review not found');
    if (review.userId !== req.user!.id && req.user!.role !== 'ADMIN') throw ApiError.forbidden();
    await prisma.review.delete({ where: { id: review.id } });
    await syncPropertyRating(review.propertyId);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});
