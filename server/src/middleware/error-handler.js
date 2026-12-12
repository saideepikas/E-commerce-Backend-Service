export function errorHandler(error, request, response, next) {
  void next;
  const status = Number.isInteger(error.status) ? error.status : 500;
  const requestId = request.id;

  if (status >= 500) {
    console.error(`[${requestId}]`, error.message);
  }

  response.status(status).json({
    error: {
      code: error.code || (status === 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR'),
      message: status >= 500 ? 'An unexpected server error occurred.' : error.message,
      ...(status < 500 && error.details ? { details: error.details } : {}),
      requestId,
    },
  });
}
