export function requireRole(role) {
  return function authorize(request, _response, next) {
    if (request.auth?.user?.role !== role) {
      const error = new Error('You do not have permission to perform this action.');
      error.status = 403;
      error.code = role === 'admin' ? 'ADMIN_REQUIRED' : 'CUSTOMER_REQUIRED';
      next(error);
      return;
    }
    next();
  };
}
