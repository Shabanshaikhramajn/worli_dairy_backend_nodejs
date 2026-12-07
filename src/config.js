// All environment-driven configuration lives here, so the rest of the code never reads process.env.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT || 4000),
    jwtSecret: env.JWT_SECRET || 'dev-only-secret-change-me',
    mockOtp: env.MOCK_OTP || '123456',
    dbPath: env.DB_PATH || path.join(here, '..', 'data', 'dairy.db'),
    uploadsDir: env.UPLOADS_DIR || path.join(here, '..', 'data', 'uploads'),
    adminDist: env.ADMIN_DIST || path.join(here, '..', '..', 'admin', 'dist'),
    devTools: env.DEV_TOOLS !== '0',
    razorpay: {
      keyId: env.RAZORPAY_KEY_ID || '',
      keySecret: env.RAZORPAY_KEY_SECRET || '',
      webhookSecret: env.RAZORPAY_WEBHOOK_SECRET || '',
      // Used only when no real keys are configured (mock gateway).
      mockSecret: 'mock-gateway-secret',
    },
    limits: {
      minRechargePaise: 10_000, // ₹100
      maxRechargePaise: 5_000_000, // ₹50,000
    },
  };
}

export function razorpayMode(config) {
  return config.razorpay.keyId && config.razorpay.keySecret ? 'razorpay' : 'mock';
}
