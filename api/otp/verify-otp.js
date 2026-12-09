export default function handler(_req, res) {
  return res.status(410).json({
    success: false,
    error: 'DEPRECATED_SERVERLESS_ROUTE',
    message: 'Legacy serverless OTP verify endpoint is disabled. Use the hardened Express /api/otp/verify-otp endpoint.',
  });
}
