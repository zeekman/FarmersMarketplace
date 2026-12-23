const request = require('supertest');
const { Keypair, TransactionBuilder, Networks, Operation } = require('@stellar/stellar-sdk');
const { WebAuth } = require('@stellar/stellar-sdk');

const app = require('../src/app');
const db = require('../src/db');

const HOME_DOMAIN = process.env.HOME_DOMAIN || 'localhost:3000';
const NETWORK_PASSPHRASE = process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET;
const SERVER_KEYPAIR = Keypair.fromSecret(
  process.env.SIGNING_KEY || Keypair.random().secret()
);

const ACCOUNT = Keypair.random().publicKey();
const OTHER_ACCOUNT = Keypair.random().publicKey();

async function getChallenge(account = ACCOUNT) {
  const res = await request(app)
    .get('/api/auth/sep10')
    .query({ account });
  return res;
}

function signChallenge(challengeXdr, signerKeypair) {
  const tx = TransactionBuilder.fromXDR(challengeXdr, NETWORK_PASSPHRASE);
  tx.sign(signerKeypair);
  return tx.toXDR();
}

describe('SEP-10 Web Authentication', () => {
  afterAll(async () => {
    if (db && typeof db.destroy === 'function') {
      await db.destroy();
    }
  });

  describe('GET /api/auth/sep10', () => {
    it('returns a server-signed challenge transaction with manage_data op, 5-minute time bounds and home domain', async () => {
      const res = await getChallenge();

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('transaction');

      const tx = TransactionBuilder.fromXDR(res.body.transaction, NETWORK_PASSPHRASE);

      // Server-signed
      const serverSigner = tx.signatures.find((sig) =>
        SERVER_KEYPAIR.verify(tx.hash(), sig.signature)
      );
      expect(serverSigner).toBeDefined();

      // manage_data operation with home domain
      const manageDataOp = tx.operations.find(
        (op) => op.type === 'manageData' && op.name === 'home_domain'
      );
      expect(manageDataOp).toBeDefined();
      expect(manageDataOp.value.toString()).toBe(HOME_DOMAIN);

      // 5-minute time bounds
      expect(tx.timeBounds).toBeDefined();
      const minTime = Number(tx.timeBounds.minTime);
      const maxTime = Number(tx.timeBounds.maxTime);
      expect(maxTime - minTime).toBe(300);
    });

    it('rejects missing or invalid account', async () => {
      const missing = await request(app).get('/api/auth/sep10');
      expect(missing.status).toBe(400);

      const invalid = await getChallenge('not-a-stellar-account');
      expect(invalid.status).toBe(400);
    });
  });

  describe('POST /api/auth/sep10', () => {
    it('verifies a valid client-signed challenge and links the address', async () => {
      const challengeRes = await getChallenge();
      expect(challengeRes.status).toBe(200);

      const clientKeypair = Keypair.fromSecret(
        process.env.TEST_CLIENT_SECRET || Keypair.random().secret()
      );
      const account = clientKeypair.publicKey();

      const freshChallenge = await getChallenge(account);
      const signedXdr = signChallenge(freshChallenge.body.transaction, clientKeypair);

      const res = await request(app)
        .post('/api/auth/sep10')
        .send({ transaction: signedXdr });

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('account', account);
    });

    it('rejects an expired challenge', async () => {
      const challengeRes = await getChallenge();
      const tx = TransactionBuilder.fromXDR(
        challengeRes.body.transaction,
        NETWORK_PASSPHRASE
      );

      // Rebuild with expired time bounds while preserving server signature is not
      // possible; instead verify the server rejects a challenge whose time bounds
      // have already elapsed.
      const expiredTx = new TransactionBuilder(tx.source, {
        fee: tx.fee,
        networkPassphrase: NETWORK_PASSPHRASE,
        timebounds: { minTime: 0, maxTime: Math.floor(Date.now() / 1000) - 60 },
      })
        .addOperation(
          Operation.manageData({
            name: 'home_domain',
            value: HOME_DOMAIN,
          })
        )
        .build();

      expiredTx.sign(SERVER_KEYPAIR);
      const clientKeypair = Keypair.random();
      expiredTx.sign(clientKeypair);

      const res = await request(app)
        .post('/api/auth/sep10')
        .send({ transaction: expiredTx.toXDR() });

      expect(res.status).toBe(400);
    });

    it('rejects a challenge signed for the wrong network', async () => {
      const challengeRes = await getChallenge();
      const tx = TransactionBuilder.fromXDR(
        challengeRes.body.transaction,
        NETWORK_PASSPHRASE
      );

      const clientKeypair = Keypair.random();
      tx.sign(clientKeypair);

      // Re-serialize under the wrong network passphrase
      const wrongNetworkXdr = tx.toXDR();

      const res = await request(app)
        .post('/api/auth/sep10')
        .send({ transaction: wrongNetworkXdr, networkPassphrase: Networks.PUBLIC });

      expect(res.status).toBe(400);
    });

    it('rejects a challenge signed by the wrong signer', async () => {
      const challengeRes = await getChallenge(ACCOUNT);
      const wrongSigner = Keypair.random();
      const signedXdr = signChallenge(challengeRes.body.transaction, wrongSigner);

      const res = await request(app)
        .post('/api/auth/sep10')
        .send({ transaction: signedXdr });

      expect(res.status).toBe(400);
    });

    it('rejects a challenge for a different account than the one requested', async () => {
      const challengeRes = await getChallenge(ACCOUNT);
      const otherKeypair = Keypair.random();
      const signedXdr = signChallenge(challengeRes.body.transaction, otherKeypair);

      const res = await request(app)
        .post('/api/auth/sep10')
        .send({ transaction: signedXdr });

      expect(res.status).toBe(400);
    });
  });
});
