-- Enforce the 1..5 review rating range at the database level. The schema
-- comment always claimed a CHECK constraint in SQL, but only Zod enforced it;
-- a direct DB write (or a future seed) could store an out-of-range rating and
-- corrupt the denormalized ratingAvg on the property.
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_rating_check" CHECK ("rating" BETWEEN 1 AND 5);
