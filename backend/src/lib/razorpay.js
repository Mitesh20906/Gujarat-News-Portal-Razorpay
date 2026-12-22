const crypto = require('node:crypto');
const Razorpay = require('razorpay');
const { safeEqualStrings } = require('./crypto');

function isPlaceholderSecret(value) {
  return (
    !value ||
    value.includes('REPLACE_ME') ||
    value === 'test_secret_placeholder'
  );
}

function isRazorpayConfigured(env) {
  return Boolean(
    env &&
      env.RAZORPAY_KEY_ID &&
      env.RAZORPAY_KEY_ID.startsWith('rzp_test_') &&
      !isPlaceholderSecret(env.RAZORPAY_KEY_ID) &&
      !isPlaceholderSecret(env.RAZORPAY_KEY_SECRET)
  );
}

function isWebhookConfigured(env) {
  if (!env || typeof env.RAZORPAY_WEBHOOK_SECRET !== 'string') {
    return false;
  }
  const secret = env.RAZORPAY_WEBHOOK_SECRET.trim();
  if (!secret || secret.includes('REPLACE_ME')) {
    return false;
  }
  // Enforce separation between webhook secret and API key secret.
  if (env.RAZORPAY_KEY_SECRET && secret === env.RAZORPAY_KEY_SECRET) {
    return false;
  }
  return true;
}

function verifyWebhookSignature({ rawBodyBuffer, signature, webhookSecret }) {
  if (
    !Buffer.isBuffer(rawBodyBuffer) ||
    rawBodyBuffer.length === 0 ||
    typeof signature !== 'string' ||
    typeof webhookSecret !== 'string' ||
    !signature ||
    !webhookSecret
  ) {
    return false;
  }

  const expected = crypto
    .createHmac('sha256', webhookSecret)
    .update(rawBodyBuffer)
    .digest('hex');

  return safeEqualStrings(expected, signature);
}

const RAZORPAY_API_BASE = 'https://api.razorpay.com/v1';

function buildBasicAuthHeader(keyId, keySecret) {
  const token = Buffer.from(`${keyId}:${keySecret}`, 'utf8').toString('base64');
  return `Basic ${token}`;
}

/**
 * Call Razorpay Refunds REST API directly via Node built-in fetch because
 * razorpay@2.9.9 payments.refund() does not forward X-Refund-Idempotency.
 */
function createRefundHttpClient({ keyId, keySecret, fetchImpl = fetch, timeoutMs = 10000 }) {
  async function requestJson(url, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        ...options,
        signal: controller.signal,
        headers: {
          Authorization: buildBasicAuthHeader(keyId, keySecret),
          Accept: 'application/json',
          ...(options.headers || {}),
        },
      });
      const text = await response.text();
      let data = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
      }
      return { ok: response.ok, status: response.status, data };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    createRefund({ razorpayPaymentId, body, idempotencyKey }) {
      return requestJson(`${RAZORPAY_API_BASE}/payments/${encodeURIComponent(razorpayPaymentId)}/refund`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Refund-Idempotency': idempotencyKey,
        },
        body: JSON.stringify(body),
      });
    },
    listRefunds({ razorpayPaymentId }) {
      return requestJson(`${RAZORPAY_API_BASE}/payments/${encodeURIComponent(razorpayPaymentId)}/refunds?count=100`, {
        method: 'GET',
      });
    },
  };
}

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

function verifyCheckoutSignature({ orderId, paymentId, signature, keySecret }) {
  if (
    typeof orderId !== 'string' ||
    typeof paymentId !== 'string' ||
    typeof signature !== 'string' ||
    typeof keySecret !== 'string' ||
    !orderId ||
    !paymentId ||
    !signature ||
    !keySecret
  ) {
    return false;
  }

  const expected = crypto
    .createHmac('sha256', keySecret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');

  return safeEqualStrings(expected, signature);
}

/**
 * Classify a Razorpay SDK / HTTP error as either:
 * - 'definitive_client_error': provider explicitly rejected (4xx except 408/429)
 * - 'ambiguous': timeout, network error, 408, 429, or 5xx (outcome unknown!)
 */
function classifyProviderError(err) {
  const statusCode =
    Number(err && err.statusCode) ||
    Number(err && err.response && err.response.status) ||
    0;
  const code = String((err && err.code) || '').toUpperCase();

  if (
    code === 'ETIMEDOUT' ||
    code === 'ECONNABORTED' ||
    code === 'ECONNRESET' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    code === 'PROVIDER_TIMEOUT'
  ) {
    return { kind: 'ambiguous', statusCode: statusCode || 504 };
  }

  if (statusCode >= 400 && statusCode < 500 && statusCode !== 408 && statusCode !== 429) {
    return { kind: 'definitive_client_error', statusCode };
  }

  return { kind: 'ambiguous', statusCode: statusCode || 503 };
}

function withTimeout(promise, timeoutMs = 10000) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error('Provider request timed out.');
      err.code = 'PROVIDER_TIMEOUT';
      reject(err);
    }, timeoutMs);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timer);
  });
}

module.exports = {
  isRazorpayConfigured,
  isWebhookConfigured,
  createRazorpayClient,
  createRefundHttpClient,
  verifyCheckoutSignature,
  verifyWebhookSignature,
  classifyProviderError,
  withTimeout,
};
