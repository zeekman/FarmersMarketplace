const express = require('express');
const router = express.Router();
const { getContractId } = require('../utils/deploymentRegistry');

const NETWORK_PASSPHRASES = {
  mainnet: 'Public Global Stellar Network ; September 2015',
  testnet: 'Test SDF Network ; September 2015',
  futurenet: 'Test SDF Future Network ; October 2022',
};

function getNetworkPassphrase() {
  const network = (process.env.STELLAR_NETWORK || 'testnet').toLowerCase();
  return NETWORK_PASSPHRASES[network] || NETWORK_PASSPHRASES.testnet;
}

function getFederationUrl(req) {
  if (process.env.FEDERATION_URL) return process.env.FEDERATION_URL;
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
  return `${proto}://${host}/federation`;
}

function getWebAuthEndpoint(req) {
  if (process.env.WEB_AUTH_ENDPOINT) return process.env.WEB_AUTH_ENDPOINT;
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
  return `${proto}://${host}/auth`;
}

function getSigningKey() {
  return process.env.STELLAR_SIGNING_KEY || process.env.SIGNING_KEY || '';
}

function getContractIds() {
  const ids = {};
  const names = ['escrow', 'escrowContract', 'escrowFactory', 'token', 'usdc'];
  for (const name of names) {
    try {
      const id = getContractId(name);
      if (id) ids[name] = id;
    } catch (_) {
      // ignore missing registry entries
    }
  }
  return ids;
}

function buildStellarToml(req) {
  const federationUrl = getFederationUrl(req);
  const webAuthEndpoint = getWebAuthEndpoint(req);
  const signingKey = getSigningKey();
  const contractIds = getContractIds();

  const lines = [
    'VERSION="2.0.0"',
    'NETWORK_PASSPHRASE="' + getNetworkPassphrase() + '"',
    'FEDERATION_SERVER="' + federationUrl + '"',
    'WEB_AUTH_ENDPOINT="' + webAuthEndpoint + '"',
  ];

  if (signingKey) {
    lines.push('SIGNING_KEY="' + signingKey + '"');
  }

  lines.push('', '[DOCUMENTATION]');
  lines.push('ORG_NAME="Handsoff"');
  lines.push('ORG_URL="https://handsoff.io"');
  lines.push('ORG_LOGO="https://handsoff.io/logo.png"');
  lines.push('ORG_DESCRIPTION="Escrow and payment infrastructure on Stellar"');

  const currencyEntries = [];
  if (contractIds.escrow || contractIds.escrowContract || contractIds.escrowFactory) {
    currencyEntries.push({
      code: 'ESCROW',
      issuer: signingKey || '',
      contract: contractIds.escrow || contractIds.escrowContract || contractIds.escrowFactory,
      name: 'Handsoff Escrow',
    });
  }
  if (contractIds.usdc) {
    currencyEntries.push({
      code: 'USDC',
      issuer: signingKey || '',
      contract: contractIds.usdc,
      name: 'USD Coin',
    });
  }
  if (contractIds.token) {
    currencyEntries.push({
      code: 'TOKEN',
      issuer: signingKey || '',
      contract: contractIds.token,
      name: 'Handsoff Token',
    });
  }

  for (const currency of currencyEntries) {
    lines.push('', '[[CURRENCIES]]');
    lines.push('code="' + currency.code + '"');
    if (currency.issuer) lines.push('issuer="' + currency.issuer + '"');
    if (currency.contract) lines.push('contract="' + currency.contract + '"');
    lines.push('name="' + currency.name + '"');
  }

  return lines.join('\n') + '\n';
}

router.get('/.well-known/stellar.toml', (req, res) => {
  res.set('Content-Type', 'text/plain; charset=utf-8');
  res.set('Access-Control-Allow-Origin', '*');
  res.send(buildStellarToml(req));
});

router.get('/federation', (req, res) => {
  const { q, type } = req.query;

  if (!q || !type) {
    return res.status(400).json({ error: 'Missing q or type parameter' });
  }

  if (type === 'name') {
    const [name, domain] = String(q).split('*');
    if (!name || !domain) {
      return res.status(400).json({ error: 'Invalid federation query' });
    }

    const knownNames = (process.env.FEDERATION_NAMES || '')
      .split(',')
      .map((n) => n.trim())
      .filter(Boolean);

    if (!knownNames.includes(name)) {
      return res.status(404).json({ error: 'Federation name not found' });
    }

    return res.json({
      stellar_address: `${name}*${domain}`,
      account_id: process.env.FEDERATION_ACCOUNT_ID || getSigningKey(),
      memo_type: 'none',
    });
  }

  if (type === 'id') {
    const accountId = String(q);
    const knownAccounts = (process.env.FEDERATION_ACCOUNTS || '')
      .split(',')
      .map((a) => a.trim())
      .filter(Boolean);

    if (knownAccounts.length > 0 && !knownAccounts.includes(accountId)) {
      return res.status(404).json({ error: 'Federation account not found' });
    }

    const domain = process.env.FEDERATION_DOMAIN || 'handsoff.io';
    const name = process.env.FEDERATION_DEFAULT_NAME || 'handsoff';

    return res.json({
      stellar_address: `${name}*${domain}`,
      account_id: accountId,
      memo_type: 'none',
    });
  }

  return res.status(400).json({ error: 'Unsupported federation type' });
});

module.exports = router;
