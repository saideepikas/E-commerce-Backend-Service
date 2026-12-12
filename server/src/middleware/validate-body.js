import { AppError } from '../utils/app-error.js';

export function validateBody(schema) {
  return (request, _response, next) => {
    const parsed = schema.safeParse(request.body ?? {});
    if (!parsed.success) {
      next(
        new AppError(400, 'VALIDATION_ERROR', 'Request body is invalid.', {
          fields: parsed.error.issues.map(({ path, message }) => ({
            field: path.join('.'),
            issue: message,
          })),
        }),
      );
      return;
    }
    request.validatedBody = parsed.data;
    next();
  };
}

export function validateParams(schema) {
  return (request, _response, next) => {
    const parsed = schema.safeParse(request.params);
    if (!parsed.success) {
      next(
        new AppError(400, 'VALIDATION_ERROR', 'Request path parameters are invalid.', {
          fields: parsed.error.issues.map(({ path, message }) => ({
            field: path.join('.'),
            issue: message,
          })),
        }),
      );
      return;
    }
    request.validatedParams = parsed.data;
    next();
  };
}

export function validateQuery(schema) {
  return (request, _response, next) => {
    const parsed = schema.safeParse(request.query);
    if (!parsed.success) {
      next(
        new AppError(400, 'INVALID_QUERY', 'Query parameters are invalid.', {
          fields: parsed.error.issues.map(({ path, message }) => ({
            field: path.join('.'),
            issue: message,
          })),
        }),
      );
      return;
    }
    request.validatedQuery = parsed.data;
    next();
  };
}
