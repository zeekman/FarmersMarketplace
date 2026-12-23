require('dotenv').config();
// CT-30: contract IDs from deployments/<network>.json when env vars are absent
require('./utils/deploymentRegistry').applyDeploymentFallback(process.env);
const { z, ZodError } = require('zod');

// Values shipped in backend/.env.example that must never be used in production.
const EXAMPLE_SECRETS = new Set([
  'your-super-secret-jwt-key-change-in-production',
  'your-refresh-token-secret-change-in-production',
  'your-encryption-secret-change-in-production',
  'change-me',
  'changeme',
  'secret',
]);

const isWeakSecret = (value) =>
  typeof value !== 'string' ||
  Buffer.byteLength(value, 'utf8') < 32 ||
  EXAMPLE_SECRETS.has(value.trim());

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),

  // Auth — required
  JWT_SECRET: z.string().min(1, 'JWT_SECRET is required'),
  REFRESH_TOKEN_SECRET: z.string().optional(),

  // Stellar
  STELLAR_NETWORK: z.enum(['testnet', 'futurenet', 'mainnet']).default('testnet'),
  STELLAR_MAINNET_CONFIRMED: z.string().optional(),
  STELLAR_HORIZON_URL: z.string().url().optional().or(z.literal('').transform(() => undefined)),
  STELLAR_FRIENDBOT_ENABLED: z.enum(['true', 'false']).default('true'),

  // Database / cache
  DATABASE_URL: z.string().optional(),
  DB_QUERY_TIMEOUT_SQLITE: z.coerce.number().int().positive().default(5000),
  DB_QUERY_TIMEOUT_POSTGRES: z.coerce.number().int().positive().default(10000),
  REDIS_URL: z.string().optional(),

  // Realtime (SSE) fan-out
  REALTIME_BACKEND: z.enum(['memory', 'redis', 'pg']).optional().or(z.literal('').transform(() => undefined)),
  SSE_MAX_CONNECTIONS_PER_USER: z.coerce.number().int().positive().default(5),

  // Origins / CORS
  CLIENT_ORIGIN: z.string().default('http://localhost:3000'),
  FRONTEND_ORIGIN: z.string().default('http://localhost:5173'),
  FRONTEND_URL: z.string().default('http://localhost:5173'),
  BACKEND_URL: z.string().default('http://localhost:4000'),
  CORS_ORIGIN: z.string().optional(),
  FEDERATION_DOMAIN: z.string().default('farmersmarket.io'),

  // Logging
  LOG_LEVEL: z.enum(['error', 'warn', 'info', 'debug']).default('info'),

  // Encryption (cooperatives)
  ENCRYPTION_SECRET: z.string().optional(),

  // SMTP
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_SECURE: z.string().optional(),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_FROM: z.string().optional(),

  // Rate limiting
  RATE_LIMIT_AUTH_MAX: z.coerce.number().int().positive().default(10),
  RATE_LIMIT_GENERAL_MAX: z.coerce.number().int().positive().default(100),
  // Per-user write limits (see middleware/userRateLimits.js)
  RATE_LIMIT_MESSAGE_USER_MAX: z.coerce.number().int().positive().default(30),
  RATE_LIMIT_MESSAGE_USER_DAILY_MAX: z.coerce.number().int().positive().default(200),
  RATE_LIMIT_REVIEW_USER_MAX: z.coerce.number().int().positive().default(10),
  RATE_LIMIT_DISPUTE_USER_MAX: z.coerce.number().int().positive().default(5),
  RATE_LIMIT_ALERT_USER_MAX: z.coerce.number().int().positive().default(50),
  RATE_LIMIT_BULK_UPLOAD_USER_MAX: z.coerce.number().int().positive().default(5),
  RATE_LIMIT_BULK_PREVIEW_USER_MAX: z.coerce.number().int().positive().default(30),

  // Platform fee
  PLATFORM_FEE_PERCENT: z.coerce.number().nonnegative().optional(),
  // Legacy contract/ ABI support is opt-in (ADR 0002); defaults to off.
  ENABLE_LEGACY_ESCROW_ABI: z.enum(['true', 'false']).default('false'),
  PLATFORM_WALLET_PUBLIC_KEY: z.string().optional(),
  PLATFORM_FEE_ACCOUNT_SECRET: z.string().optional(),
  FEE_BUMP_THRESHOLD_XLM: z.coerce.number().positive().optional(),

  // Orders
  MAX_ORDER_QUANTITY: z.coerce.number().int().positive().default(10000),

  // Soroban
  SOROBAN_RPC_URL: z.string().optional(),
  SOROBAN_ESCROW_CONTRACT_ID: z.string().optional(),
  SOROBAN_XLM_TOKEN_CONTRACT_ID: z.string().optional(),
  SOROBAN_SIMULATION_SOURCE_PUBLIC_KEY: z.string().optional(),
  SOROBAN_ESCROW_TIMEOUT_DAYS: z.coerce.number().int().positive().default(14),
  SOROBAN_CREATOR_EARNINGS_CONTRACT_ID: z.string().optional(),

  // Reward token contract
  REWARD_TOKEN_CONTRACT_ID: z.string().optional(),
  REWARD_TOKEN_ADMIN_SECRET: z.string().optional(),

  // Reward token classic Stellar asset (for trustline UI)
  REWARD_TOKEN_CODE: z.string().optional().default('FRT'),
  REWARD_TOKEN_ISSUER: z.string().optional(),

  // DEX / order book
  USDC_ISSUER: z.string().default('GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'),
  ALLOWED_PAY_ASSETS: z.string().optional(),
  PATH_PAYMENT_SLIPPAGE_PCT: z.coerce.number().min(0).max(50).default(0.5),
  PATH_QUOTE_TTL_SECONDS: z.coerce.number().int().positive().default(30),

  // Web Push
  WEB_PUSH_VAPID_PUBLIC_KEY: z.string().optional(),
  WEB_PUSH_VAPID_PRIVATE_KEY: z.string().optional(),
  WEB_PUSH_VAPID_SUBJECT: z.string().default('mailto:admin@farmersmarketplace.com'),

  // Proxy
  TRUST_PROXY: z.string().optional(),

  // Geo API
  GEO_API_TIMEOUT_MS: z.coerce.number().int().positive().default(2000),

  // Freshness alerts
  FRESHNESS_ALERT_DAYS: z.coerce.number().int().positive().default(3),

  // Background jobs
  RUN_JOBS: z.enum(['true', 'false']).default('false'),

  // Swagger UI
  SWAGGER_ENABLED: z.enum(['true', 'false']).default('true'),
}).superRefine((data, ctx) => {
  const realtimeRequires = { redis: 'REDIS_URL', pg: 'DATABASE_URL' }[data.REALTIME_BACKEND];
  if (realtimeRequires && !data[realtimeRequires]) {
    ctx.addIssue({
      code: 'custom',
      path: ['REALTIME_BACKEND'],
      message: `REALTIME_BACKEND=${data.REALTIME_BACKEND} requires ${realtimeRequires}`,
    });
  }
  if (data.NODE_ENV !== 'production') return;

  if (isWeakSecret(data.JWT_SECRET)) {
    ctx.addIssue({
      code: 'custom',
      path: ['JWT_SECRET'],
      message: 'JWT_SECRET must be at least 32 bytes and not a default/example value in production',
    });
  }

  if (!data.REFRESH_TOKEN_SECRET) {
    ctx.addIssue({
      code: 'custom',
      path: ['REFRESH_TOKEN_SECRET'],
      message: 'REFRESH_TOKEN_SECRET is required in production',
    });
  } else if (data.REFRESH_TOKEN_SECRET === data.JWT_SECRET) {
    ctx.addIssue({
      code: 'custom',
      path: ['REFRESH_TOKEN_SECRET'],
      message: 'REFRESH_TOKEN_SECRET must differ from JWT_SECRET in production',
    });
  } else if (isWeakSecret(data.REFRESH_TOKEN_SECRET)) {
    ctx.addIssue({
      code: 'custom',
      path: ['REFRESH_TOKEN_SECRET'],
      message: 'REFRESH_TOKEN_SECRET must be at least 32 bytes and not a default/example value in production',
    });
  }

  if (data.ENCRYPTION_SECRET && isWeakSecret(data.ENCRYPTION_SECRET)) {
    ctx.addIssue({
      code: 'custom',
      path: ['ENCRYPTION_SECRET'],
      message: 'ENCRYPTION_SECRET must be at least 32 bytes and not a default/example value in production',
    });
  }

  if (data.STELLAR_NETWORK === 'mainnet' && data.STELLAR_FRIENDBOT_ENABLED === 'true') {
    ctx.addIssue({
      code: 'custom',
      path: ['STELLAR_FRIENDBOT_ENABLED'],
      message: 'Friendbot funding must be disabled on mainnet',
    });
  }

  if (data.SWAGGER_ENABLED === 'true') {
    ctx.addIssue({
      code: 'custom',
      path: ['SWAGGER_ENABLED'],
      message: 'Swagger UI must not be exposed in production',
    });
  }
});

let env;
try {
  env = EnvSchema.parse(process.env);
} catch (err) {
  if (err instanceof ZodError) {
    console.error('[config] Invalid or missing environment variables:');
    err.issues.forEach(e => {
      console.error(`  ${e.path.join('.') || '(root)'}: ${e.message}`);
    });
    console.error('[config] Copy backend/.env.example to backend/.env and fill in the required values.');
    process.exit(1);
  }
  throw err;
}

const config = {
  port: env.PORT,
  nodeEnv: env.NODE_ENV,
  jwtSecret: env.JWT_SECRET,
  refreshTokenSecret: env.REFRESH_TOKEN_SECRET || env.JWT_SECRET,

  // Stellar / Soroban
  stellarNetwork: env.STELLAR_NETWORK,
  stellarHorizonUrl: env.STELLAR_HORIZON_URL || null,
  stellarFriendbotEnabled: env.STELLAR_FRIENDBOT_ENABLED === 'true',
  platformFeePercent: env.PLATFORM_FEE_PERCENT ?? 0,
  enableLegacyEscrowAbi: env.ENABLE_LEGACY_ESCROW_ABI === 'true',
  platformWalletPublicKey: env.PLATFORM_WALLET_PUBLIC_KEY || null,
  platformFeeAccountSecret: env.PLATFORM_FEE_ACCOUNT_SECRET || null,
  feeBumpThresholdXlm: env.FEE_BUMP_THRESHOLD_XLM ?? 2,
  sorobanEscrowContractId: env.SOROBAN_ESCROW_CONTRACT_ID || null,
  sorobanXlmTokenContractId: env.SOROBAN_XLM_TOKEN_CONTRACT_ID || null,
  sorobanSimulationSourcePublicKey: env.SOROBAN_SIMULATION_SOURCE_PUBLIC_KEY || null,
  sorobanEscrowTimeoutDays: env.SOROBAN_ESCROW_TIMEOUT_DAYS,
  sorobanCreatorEarningsContractId: env.SOROBAN_CREATOR_EARNINGS_CONTRACT_ID || null,
  rewardTokenContractId: env.REWARD_TOKEN_CONTRACT_ID || null,
  rewardTokenAdminSecret: env.REWARD_TOKEN_ADMIN_SECRET || null,
  rewardTokenCode: env.REWARD_TOKEN_CODE || 'FRT',
  rewardTokenIssuer: env.REWARD_TOKEN_ISSUER || null,
  usdcIssuer: env.USDC_ISSUER,
  allowedPayAssets: env.ALLOWED_PAY_ASSETS
    ? env.ALLOWED_PAY_ASSETS.split(',').map((s) => s.trim()).filter(Boolean)
    : ['native', `USDC:${env.USDC_ISSUER}`],
  pathPaymentSlippagePct: env.PATH_PAYMENT_SLIPPAGE_PCT,
  pathQuoteTtlSeconds: env.PATH_QUOTE_TTL_SECONDS,

  // Origins / federation
  clientOrigin: env.CLIENT_ORIGIN,
  corsOrigin: env.CORS_ORIGIN || env.FRONTEND_ORIGIN,
  frontendUrl: env.FRONTEND_URL,
  federationDomain: env.FEDERATION_DOMAIN,

  // Database / cache
  databaseUrl: env.DATABASE_URL || null,
  redisUrl: env.REDIS_URL || null,
  GEO_API_TIMEOUT_MS: env.GEO_API_TIMEOUT_MS,
  freshnessAlertDays: env.FRESHNESS_ALERT_DAYS,

  // Background jobs / Swagger
  runJobs: env.RUN_JOBS === 'true',
  swaggerEnabled: env.SWAGGER_ENABLED === 'true',
  // Per-user write limits
  userRateLimits: {
    messagesPerMinute: env.RATE_LIMIT_MESSAGE_USER_MAX,
    messagesPerDay: env.RATE_LIMIT_MESSAGE_USER_DAILY_MAX,
    reviewsPerHour: env.RATE_LIMIT_REVIEW_USER_MAX,
    disputesPerDay: env.RATE_LIMIT_DISPUTE_USER_MAX,
    alertsPerDay: env.RATE_LIMIT_ALERT_USER_MAX,
    bulkUploadsPerHour: env.RATE_LIMIT_BULK_UPLOAD_USER_MAX,
    bulkPreviewsPerHour: env.RATE_LIMIT_BULK_PREVIEW_USER_MAX,
  },
};

module.exports = config;
