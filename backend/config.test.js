'use strict';

/**
 * Tests for boot-time configuration validation (issue #1871).
 *
 * The config module validates every environment variable with a zod schema
 * and fails fast, reporting all invalid variables at once. Production mode
 * additionally refuses weak/default secrets, Friendbot funding on mainnet,
 * and an exposed Swagger UI.
 */

const path = require('path');

const CONFIG_PATH = path.resolve(__dirname, 'config.js');

const BASE_ENV = {
  NODE_ENV: 'test',
  PORT: '3000',
  JWT_SECRET: 'a'.repeat(48),
  ENCRYPTION_SECRET: 'b'.repeat(48),
  STELLAR_NETWORK: 'testnet',
  STELLAR_HORIZON_URL: 'https://horizon-testnet.stellar.org',
  STELLAR_NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
  STELLAR_CONTRACT_ID: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
  STELLAR_FRIENDBOT_URL: 'https://friendbot.stellar.org',
  ENABLE_FRIENDBOT_FUNDING: 'false',
  SMTP_HOST: 'smtp.example.com',
  SMTP_PORT: '587',
  SMTP_USER: 'user@example.com',
  SMTP_PASS: 'smtp-password',
  SMTP_FROM: 'no-reply@example.com',
  VAPID_PUBLIC_KEY: 'public-vapid-key',
  VAPID_PRIVATE_KEY: 'private-vapid-key',
  VAPID_SUBJECT: 'mailto:admin@example.com',
  RUN_JOBS: 'false',
  RATE_LIMIT_WINDOW_MS: '900000',
  RATE_LIMIT_MAX: '100',
  ENABLE_SWAGGER: 'false',
};

function loadConfig(overrides = {}) {
  const env = { ...BASE_ENV, ...overrides };
  const previous = { ...process.env };

  // Clear any ambient values so the schema sees only the test env.
  for (const key of Object.keys(process.env)) {
    if (!(key in env)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, env);

  jest.resetModules();
  try {
    return require(CONFIG_PATH);
  } finally {
    process.env = previous;
  }
}

function expectConfigError(overrides, expectedVars) {
  let thrown;
  try {
    loadConfig(overrides);
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBeDefined();
  const message = String(thrown && thrown.message ? thrown.message : thrown);
  for (const name of expectedVars) {
    expect(message).toContain(name);
  }
  return message;
}

describe('config validation', () => {
  describe('valid configuration', () => {
    it('loads with a complete, valid environment', () => {
      const config = loadConfig();
      expect(config).toBeDefined();
      expect(config.STELLAR_NETWORK).toBe('testnet');
    });

    it('applies defaults for optional variables', () => {
      const config = loadConfig({
        PORT: undefined,
        RUN_JOBS: undefined,
        RATE_LIMIT_WINDOW_MS: undefined,
        RATE_LIMIT_MAX: undefined,
      });
      expect(config).toBeDefined();
    });
  });

  describe('missing variables', () => {
    it('fails when JWT_SECRET is missing', () => {
      expectConfigError({ JWT_SECRET: undefined }, ['JWT_SECRET']);
    });

    it('fails when ENCRYPTION_SECRET is missing', () => {
      expectConfigError({ ENCRYPTION_SECRET: undefined }, ['ENCRYPTION_SECRET']);
    });

    it('fails when STELLAR_NETWORK is missing', () => {
      expectConfigError({ STELLAR_NETWORK: undefined }, ['STELLAR_NETWORK']);
    });

    it('fails when a contract ID is missing', () => {
      expectConfigError({ STELLAR_CONTRACT_ID: undefined }, ['STELLAR_CONTRACT_ID']);
    });
  });

  describe('invalid values', () => {
    it('rejects an unknown STELLAR_NETWORK', () => {
      expectConfigError({ STELLAR_NETWORK: 'devnet' }, ['STELLAR_NETWORK']);
    });

    it('rejects a non-numeric PORT', () => {
      expectConfigError({ PORT: 'not-a-port' }, ['PORT']);
    });

    it('rejects a non-numeric SMTP_PORT', () => {
      expectConfigError({ SMTP_PORT: 'abc' }, ['SMTP_PORT']);
    });

    it('rejects a non-boolean RUN_JOBS', () => {
      expectConfigError({ RUN_JOBS: 'sometimes' }, ['RUN_JOBS']);
    });

    it('rejects a non-numeric rate-limit value', () => {
      expectConfigError({ RATE_LIMIT_MAX: 'lots' }, ['RATE_LIMIT_MAX']);
    });
  });

  describe('error reporting', () => {
    it('lists all invalid variables at once', () => {
      const message = expectConfigError(
        {
          JWT_SECRET: undefined,
          ENCRYPTION_SECRET: undefined,
          STELLAR_NETWORK: 'devnet',
          PORT: 'not-a-port',
        },
        ['JWT_SECRET', 'ENCRYPTION_SECRET', 'STELLAR_NETWORK', 'PORT']
      );
      expect(message).toBeTruthy();
    });
  });

  describe('production hardening', () => {
    const prodBase = { NODE_ENV: 'production' };

    it('refuses weak JWT_SECRET (length < 32)', () => {
      expectConfigError(
        { ...prodBase, JWT_SECRET: 'short-secret' },
        ['JWT_SECRET']
      );
    });

    it('refuses weak ENCRYPTION_SECRET (length < 32)', () => {
      expectConfigError(
        { ...prodBase, ENCRYPTION_SECRET: 'short-secret' },
        ['ENCRYPTION_SECRET']
      );
    });

    it('refuses default secrets copied from .env.example', () => {
      expectConfigError(
        {
          ...prodBase,
          JWT_SECRET: 'your-super-secret-jwt-key-change-in-production',
          ENCRYPTION_SECRET: 'your-32-character-encryption-secret-change-me',
        },
        ['JWT_SECRET', 'ENCRYPTION_SECRET']
      );
    });

    it('refuses Friendbot funding enabled on mainnet', () => {
      expectConfigError(
        {
          ...prodBase,
          STELLAR_NETWORK: 'mainnet',
          ENABLE_FRIENDBOT_FUNDING: 'true',
        },
        ['ENABLE_FRIENDBOT_FUNDING']
      );
    });

    it('refuses Swagger UI exposed in production', () => {
      expectConfigError(
        { ...prodBase, ENABLE_SWAGGER: 'true' },
        ['ENABLE_SWAGGER']
      );
    });

    it('accepts a hardened production configuration', () => {
      const config = loadConfig({
        ...prodBase,
        STELLAR_NETWORK: 'mainnet',
        ENABLE_FRIENDBOT_FUNDING: 'false',
        ENABLE_SWAGGER: 'false',
      });
      expect(config).toBeDefined();
      expect(config.STELLAR_NETWORK).toBe('mainnet');
    });
  });
});
