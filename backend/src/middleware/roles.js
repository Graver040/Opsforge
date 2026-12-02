export function requireOperator(request, response, next) {
  if (!['operator', 'admin'].includes(request.user.role)) {
    return response.status(403).json({ error: 'Operator access required.' });
  }
  return next();
}

export function requireAdmin(request, response, next) {
  if (request.user.role !== 'admin') {
    return response.status(403).json({ error: 'Administrator access required.' });
  }
  return next();
}
