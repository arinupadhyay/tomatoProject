import { z } from 'zod';

const riderIdParams = z.object({
  id: z.string().uuid('Rider ID must be a valid UUID.'),
});

const offerParams = riderIdParams.extend({
  offerId: z.string().uuid('Offer ID must be a valid UUID.'),
});

export const listRiderOffersSchema = {
  params: riderIdParams,
  query: z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(50).default(20),
    status: z
      .enum(['PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED', 'ALL'])
      .default('PENDING'),
  }),
};

/** Also takes `lat` and `lng`, as the internship brief writes positions. */
function expandCoordinateNames(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return body;
  }
  const { lat, lng, ...rest } = body;
  // A mix of both spellings is left as it is, so strict() refuses it instead of picking one.
  const isShortForm =
    lat !== undefined && lng !== undefined && !('latitude' in body) && !('longitude' in body);
  return isShortForm ? { ...rest, latitude: lat, longitude: lng } : body;
}

export const updateRiderLocationSchema = {
  params: riderIdParams,
  body: z.preprocess(
    expandCoordinateNames,
    z
      .object({
        // Geographic bounds are checked by validateCoordinates in the service.
        latitude: z.number(),
        longitude: z.number(),
        heading: z.number().min(0).max(360).nullable().optional(),
        // Kilometres per hour, matching RiderLocationHistory.speedKmh.
        speed: z.number().min(0).max(300).nullable().optional(),
        // When the GPS fix was taken: ISO 8601 or epoch milliseconds. Defaults to arrival time.
        timestamp: z
          .union([z.string().datetime({ offset: true }), z.number().int().positive()])
          .nullable()
          .optional(),
      })
      .strict(),
  ),
};

export const updateRiderAvailabilitySchema = {
  params: riderIdParams,
  body: z.object({ availability: z.enum(['OFFLINE', 'AVAILABLE', 'BUSY']) }).strict(),
};

export const verifyRiderSchema = {
  params: riderIdParams,
  body: z.object({ action: z.enum(['APPROVE', 'SUSPEND']) }).strict(),
};

export const acceptOfferSchema = { params: offerParams };

export const rejectOfferSchema = {
  params: offerParams,
  // The reason is optional, so a request without a body is valid too.
  body: z
    .object({ reason: z.string().trim().min(1).max(255).optional() })
    .strict()
    .optional()
    .transform((body) => body ?? {}),
};
