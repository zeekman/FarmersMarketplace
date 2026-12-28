'use strict';

const db = require('../db/schema');
const { invokeEscrowContract } = require('../utils/stellar');
const { decryptUserSecretKey } = require('../utils/crypto');
const mailer = require('../utils/mailer');
const logger = require('../logger');

async function closeExpiredAuctions() {
  const nowExpression = db.isPostgres ? 'NOW()' : "datetime('now')";
  const expiredPredicate = db.isPostgres
    ? `a.ends_at <= ${nowExpression}`
    : `julianday(a.ends_at) <= julianday(${nowExpression})`;
  const { rows: expired } = await db.query(
    `SELECT a.*, u.stellar_public_key AS farmer_wallet, u.email AS farmer_email, u.name AS farmer_name
     FROM auctions a
     JOIN users u ON a.farmer_id = u.id
     WHERE a.status = 'open' AND ${expiredPredicate}`
  );

  for (const auction of expired) {
    const claim = await db.query(
      `UPDATE auctions SET status = 'settling'
       WHERE id = $1 AND status = 'open' AND ${db.isPostgres
        ? `ends_at <= ${nowExpression}`
        : `julianday(ends_at) <= julianday(${nowExpression})`}
       RETURNING id`,
      [auction.id]
    );
    if (!claim.rows.length) continue;

    const { rows: winnerRows } = await db.query(
      `SELECT b.buyer_id, b.amount,
              u.stellar_public_key AS buyer_wallet,
              u.stellar_secret_key AS buyer_secret,
              u.email AS buyer_email, u.name AS buyer_name
       FROM bids b
       JOIN users u ON b.buyer_id = u.id
       WHERE b.auction_id = $1
       ORDER BY b.amount DESC, b.created_at ASC
       LIMIT 1`,
      [auction.id]
    );
    const winner = winnerRows[0];

    if (!winner) {
      await db.query(
        `UPDATE auctions SET status = 'settled', closed_at = ${nowExpression}
         WHERE id = $1 AND status = 'settling'`,
        [auction.id]
      );

      logger.info(`[auctionCron] Auction #${auction.id} settled (no bids)`);
      continue;
    }

    const reserveMet =
      auction.reserve_price === null ||
      auction.reserve_price === undefined ||
      winner.amount >= auction.reserve_price;

    if (!reserveMet) {
      await db.query(
        `UPDATE auctions
         SET status = 'settled', winner_notified = 1, closed_at = ${nowExpression}
         WHERE id = $1 AND status = 'settling'`,
        [auction.id]
      );

      const { rows: bidders } = await db.query(
        `SELECT DISTINCT u.email, u.name
         FROM bids b
         JOIN users u ON b.buyer_id = u.id
         WHERE b.auction_id = $1`,
        [auction.id]
      );

      for (const bidder of bidders) {
        await mailer
          .sendAuctionNoSaleEmail({ bidder, auction })
          .catch(() => {});
      }

      logger.info(
        `[auctionCron] Auction #${auction.id} settled without a sale (reserve not met)`
      );
      continue;
    }

    try {
      const { rows: insertedOrders } = await db.query(
        `INSERT INTO orders (buyer_id, product_id, quantity, total_price, status, auction_id)
         VALUES ($1, $2, 1, $3, 'pending', $4)
         ON CONFLICT (auction_id) DO NOTHING
         RETURNING id, buyer_id, product_id, total_price`,
        [winner.buyer_id, auction.product_id, winner.amount, auction.id]
      );
      const { rows: orderRows } = insertedOrders.length
        ? { rows: insertedOrders }
        : await db.query(
            `SELECT id, buyer_id, product_id, total_price
             FROM orders WHERE auction_id = $1`,
            [auction.id]
          );
      const order = orderRows[0];
      if (
        !order ||
        Number(order.buyer_id) !== Number(winner.buyer_id) ||
        Number(order.product_id) !== Number(auction.product_id) ||
        Number(order.total_price) !== Number(winner.amount)
      ) {
        throw new Error(`Auction #${auction.id} has an inconsistent settlement order`);
      }

      const timeoutDays = parseInt(process.env.SOROBAN_ESCROW_TIMEOUT_DAYS || '14', 10);
      const timeoutUnix = Math.floor(Date.now() / 1000) + timeoutDays * 24 * 60 * 60;
      const result = await invokeEscrowContract({
        action: 'deposit',
        senderSecret: await decryptUserSecretKey(winner.buyer_secret),
        orderId: order.id,
        buyerPublicKey: winner.buyer_wallet,
        farmerPublicKey: auction.farmer_wallet,
        amount: winner.amount,
        timeoutUnix,
      });
      const txHash = result.txHash;

      await db.query(
        `UPDATE orders
         SET status = 'paid', stellar_tx_hash = $1, escrow_balance_id = $2,
             escrow_status = 'funded', timeout_unix = $3
         WHERE id = $4`,
        [txHash, `soroban:${order.id}`, timeoutUnix, order.id]
      );
      const settled = await db.query(
        `UPDATE auctions
         SET status = 'settled', winner_id = $1, winner_notified = 1,
             closed_at = ${nowExpression}
         WHERE id = $2 AND status = 'settling'`,
        [winner.buyer_id, auction.id]
      );
      if (!settled.rowCount) throw new Error(`Auction #${auction.id} settlement claim was lost`);

      await mailer
        .sendAuctionWinnerEmail({ winner, auction, txHash })
        .catch(() => {});

      await mailer
        .sendAuctionSaleEmail({
          farmer: auction,
          winner,
          txHash,
        })
        .catch(() => {});

      logger.info(
        `[auctionCron] Auction #${auction.id} settled. Winner: ${winner.buyer_id} TX: ${txHash}`
      );
    } catch (e) {
      logger.error(
        `[auctionCron] Auction #${auction.id} settlement failed and remains settling: ${e.message}`
      );
    }
  }
}

function runAuctionJob() {
  closeExpiredAuctions().catch((error) => {
    logger.error('[auctionCron] Job error', {
      message: error.message,
    });
  });
}

function startAuctionJob() {
  setInterval(runAuctionJob, 60 * 1000);
  runAuctionJob();
}

module.exports = {
  closeExpiredAuctions,
  runAuctionJob,
  startAuctionJob,
};