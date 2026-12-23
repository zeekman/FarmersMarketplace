'use strict';

const { z } = require('zod');

const STELLAR_NETWORKS = ['testnet', 'futurenet', 'mainnet'];

const stellarConfigSchema = z.object({
  STELLAR_NETWORK: z.enum(STELLAR_NETWORKS).default('testnet'),
  STELLAR_HORIZON_URL: z.string().url().optional(),
  STELLAR_SOROBAN_RPC_URL: z.string().url().optional(),
  STELLAR_NETWORK_PASSPHRASE: z.string().min(1).optional(),
  STELLAR_CONTRACT_ID: z.string().min(1).optional(),
  STELLAR_FRIENDBOT_URL: z.string().url().optional(),
  STELLAR_FRIENDBOT_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  STELLAR_FUNDING_SECRET: z.string().min(1).optional(),
});

const DEFAULT_HORIZON_URLS = {
  testnet: 'https://horizon-testnet.stellar.org',
  futurenet: 'https://horizon-futurenet.stellar.org',
  mainnet: 'https://horizon.stellar.org',
};

const DEFAULT_RPC_URLS = {
  testnet: 'https://soroban-testnet.stellar.org',
  futurenet: 'https://rpc-futurenet.stellar.org',
  mainnet: 'https://soroban.stellar.org',
};

const DEFAULT_PASSPHRASES = {
  testnet: 'Test SDF Network ; September 2015',
  futurenet: 'Test SDF Future Network ; October 2022',
  mainnet: 'Public Global Stellar Network ; September 2015',
};

const DEFAULT_FRIENDBOT_URLS = {
  testnet: 'https://friendbot.stellar.org',
  futurenet: 'https://friendbot-futurenet.stellar.org',
};

function formatIssues(issues) {
  return issues
    .map((issue) => {
      const path = issue.path.join('.') || '(root)';
      return `  - ${path}: ${issue.message}`;
    })
    .join('\n');
}

function loadStellarConfig(env = process.env) {
  const parsed = stellarConfigSchema.safeParse(env);

  if (!parsed.success) {
    const error = new Error(
      `Invalid Stellar configuration:\n${formatIssues(parsed.error.issues)}`
    );
    error.name = 'StellarConfigError';
    error.issues = parsed.error.issues;
    throw error;
  }

  const data = parsed.data;
  const network = data.STELLAR_NETWORK;

  if (network === 'mainnet' && data.STELLAR_FRIENDBOT_ENABLED) {
    const error = new Error(
      'Invalid Stellar configuration:\n  - STELLAR_FRIENDBOT_ENABLED: Friendbot funding must not be enabled on mainnet'
    );
    error.name = 'StellarConfigError';
    throw error;
  }

  return {
    network,
    horizonUrl: data.STELLAR_HORIZON_URL || DEFAULT_HORIZON_URLS[network],
    sorobanRpcUrl: data.STELLAR_SOROBAN_RPC_URL || DEFAULT_RPC_URLS[network],
    networkPassphrase:
      data.STELLAR_NETWORK_PASSPHRASE || DEFAULT_PASSPHRASES[network],
    contractId: data.STELLAR_CONTRACT_ID,
    friendbotEnabled: data.STELLAR_FRIENDBOT_ENABLED,
    friendbotUrl:
      data.STELLAR_FRIENDBOT_URL || DEFAULT_FRIENDBOT_URLS[network],
    fundingSecret: data.STELLAR_FUNDING_SECRET,
  };
}

let cachedConfig = null;

function getStellarConfig() {
  if (!cachedConfig) {
    cachedConfig = loadStellarConfig();
  }
  return cachedConfig;
}

function resetStellarConfig() {
  cachedConfig = null;
}

module.exports = {
  STELLAR_NETWORKS,
  stellarConfigSchema,
  loadStellarConfig,
  getStellarConfig,
  resetStellarConfig,
};
