export default function handler(_req, res) {
  return res.status(410).json({
    success: false,
    error: 'DEPRECATED_SERVERLESS_ROUTE',
    message: 'Legacy serverless SMS test endpoint is disabled. Use the hardened Express /api/sms/test-send endpoint.',
  });
}
