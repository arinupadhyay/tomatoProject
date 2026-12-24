/**
 * Validates req.body, req.params, and/or req.query using Zod schemas.
 * Stores sanitized/parsed values on req.validated (and updates req.body).
 */
export function validate(schemas) {
  return (req, res, next) => {
    const validated = {};

    if (schemas.body) {
      const result = schemas.body.safeParse(req.body);
      if (!result.success) {
        return next(result.error);
      }
      req.body = result.data;
      validated.body = result.data;
    }

    if (schemas.params) {
      const result = schemas.params.safeParse(req.params);
      if (!result.success) {
        return next(result.error);
      }
      validated.params = result.data;
    }

    if (schemas.query) {
      const result = schemas.query.safeParse(req.query);
      if (!result.success) {
        return next(result.error);
      }
      validated.query = result.data;
    }

    req.validated = validated;
    return next();
  };
}
