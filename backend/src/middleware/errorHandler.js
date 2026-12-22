function notFoundHandler(_req, res) {
  return res.status(404).json({
    error: 'Route not found.',
    code: 'NOT_FOUND',
  });
}

function errorHandler(err, _req, res, _next) {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({
      error: 'Malformed JSON request body.',
      code: 'INVALID_JSON',
    });
  }

  if (err && err.code === 'P2002') {
    return res.status(409).json({
      error: 'A record with this unique value already exists.',
      code: 'CONFLICT',
    });
  }

  const statusCode = err && Number.isInteger(err.statusCode) ? err.statusCode : 500;
  const message =
    statusCode >= 500 ? 'Internal server error.' : err.message || 'Request failed.';

  if (statusCode >= 500 && process.env.NODE_ENV !== 'test') {
    console.error('[error]', err.message);
  }

  return res.status(statusCode).json({
    error: message,
    code: err && err.code ? String(err.code) : statusCode >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR',
  });
}

module.exports = {
  notFoundHandler,
  errorHandler,
};
