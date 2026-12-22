const Razorpay = require('razorpay');

/**
 * Factory for the official Razorpay Test Mode SDK client.
 * Payment transaction methods (orders, verification, webhooks, refunds)
 * are intentionally deferred to Phase 2 and Phase 3.
 */
function createRazorpayClient({ keyId, keySecret }) {
  if (!keyId || !keySecret) {
    throw new Error('RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are required.');
  }
  if (!keyId.startsWith('rzp_test_')) {
    throw new Error(
      'Only Razorpay Test Mode keys (rzp_test_*) are allowed in this project.'
    );
  }
  return new Razorpay({
    key_id: keyId,
    key_secret: keySecret,
  });
}

module.exports = {
  createRazorpayClient,
};
