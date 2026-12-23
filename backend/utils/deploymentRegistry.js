'use strict';

/**
 * Deployment registry for escrow contract IDs and SEP-1 metadata.
 *
 * Contract IDs are sourced from environment configuration so that the
 * published `stellar.toml` and federation responses always reflect the
 * currently deployed network.
 */

const NETWORK_PASSPHRASES = {
  mainnet: 'Public Global Stellar Network ; September 2015',
  public: 'Public Global Stellar Network ; September 2015',
  testnet: 'Test SDF Network ; September 2015',
  futurenet: 'Test SDF Future Network ; October 2022',
  standalone: 'Standalone Network ; February 2017',
};

function getNetwork() {
  return (process.env.STELLAR_NETWORK || process.env.NETWORK || 'testnet').toLowerCase();
}

function getNetworkPassphrase() {
  if (process.env.NETWORK_PASSPHRASE) {
    return process.env.NETWORK_PASSPHRASE;
  }
  return NETWORK_PASSPHRASES[getNetwork()] || NETWORK_PASSPHRASES.testnet;
}

function getDomain() {
  return process.env.DOMAIN || process.env.APP_DOMAIN || 'localhost';
}

function getFederationUrl() {
  if (process.env.FEDERATION_SERVER) {
    return process.env.FEDERATION_SERVER;
  }
  return `https://${getDomain()}/federation`;
}

function getWebAuthEndpoint() {
  if (process.env.WEB_AUTH_ENDPOINT) {
    return process.env.WEB_AUTH_ENDPOINT;
  }
  return `https://${getDomain()}/auth`;
}

function getSigningKey() {
  return process.env.SIGNING_KEY || process.env.STELLAR_SIGNING_KEY || '';
}

function getContractIds() {
  return {
    escrow: process.env.ESCROW_CONTRACT_ID || '',
    escrowFactory: process.env.ESCROW_FACTORY_CONTRACT_ID || '',
    milestoneEscrow: process.env.MILESTONE_ESCROW_CONTRACT_ID || '',
  };
}

function getDeploymentRegistry() {
  return {
    network: getNetwork(),
    networkPassphrase: getNetworkPassphrase(),
    domain: getDomain(),
    federationUrl: getFederationUrl(),
    webAuthEndpoint: getWebAuthEndpoint(),
    signingKey: getSigningKey(),
    contractIds: getContractIds(),
  };
}

function escapeTomlString(value) {
  return String(value || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Build a complete SEP-1 stellar.toml document from the deployment registry.
 */
function buildStellarToml() {
  const registry = getDeploymentRegistry();
  const lines = [
    'VERSION="2.0.0"',
    '',
    'NETWORK_PASSPHRASE="' + escapeTomlString(registry.networkPassphrase) + '"',
    'FEDERATION_SERVER="' + escapeTomlString(registry.federationUrl) + '"',
    'WEB_AUTH_ENDPOINT="' + escapeTomlString(registry.webAuthEndpoint) + '"',
    'SIGNING_KEY="' + escapeTomlString(registry.signingKey) + '"',
    '',
    '[DOCUMENTATION]',
    'ORG_NAME="Escrow"',
    'ORG_URL="https://' + escapeTomlString(registry.domain) + '"',
    'ORG_LOGO="https://' + escapeTomlString(registry.domain) + '/logo.png"',
    'ORG_DESCRIPTION="Stellar escrow platform"',
    '',
  ];

  const currencies = [
    { code: 'ESCROW', issuer: registry.contractIds.escrow },
    { code: 'ESCROW_FACTORY', issuer: registry.contractIds.escrowFactory },
    { code: 'MILESTONE_ESCROW', issuer: registry.contractIds.milestoneEscrow },
  ];

  for (const currency of currencies) {
    if (!currency.issuer) continue;
    lines.push('[[CURRENCIES]]');
    lines.push('code="' + escapeTomlString(currency.code) + '"');
    lines.push('issuer="' + escapeTomlString(currency.issuer) + '"');
    lines.push('status="live"');
    lines.push('');
  }

  return lines.join('\n');
}

module.exports = {
  NETWORK_PASSPHRASES,
  getNetwork,
  getNetworkPassphrase,
  getDomain,
  getFederationUrl,
  getWebAuthEndpoint,
  getSigningKey,
  getContractIds,
  getDeploymentRegistry,
  buildStellarToml,
};
