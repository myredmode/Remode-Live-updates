export default function handler(_req, res) {
  return res.status(410).json({
    success: false,
    error: 'DEPRECATED_SERVERLESS_ROUTE',
    message: 'Legacy serverless API gateway is disabled. All API traffic must route through the hardened Express server.',
  });
}
