const nodemailer = require('nodemailer');
const logger = require('../logger');

// Check if SMTP is configured
const SMTP_CONFIGURED = !!(
  process.env.SMTP_HOST &&
  process.env.SMTP_USER &&
  process.env.SMTP_PASS
);

if (!SMTP_CONFIGURED) {
  logger.warn('[mailer] SMTP not configured — emails will be skipped');
}

const transporter = SMTP_CONFIGURED
  ? nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: parseInt(process.env.SMTP_PORT || '587'),
      secure: process.env.SMTP_SECURE === 'true',
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    })
  : null;

const CRITICAL_TYPES = new Set(['order_confirmation', 'password_reset']);
const RETRY_DELAYS = [1000, 2000, 4000];

async function sendWithRetry(mailOptions, type, db) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await transporter.sendMail(mailOptions);
      return;
    } catch (err) {
      lastErr = err;
      if (attempt < 2) {
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAYS[attempt]));
      }
    }
  }
  logger.error('[mailer] sendWithRetry failed', {
    recipient: mailOptions.to,
    subject: mailOptions.subject,
    error: lastErr.message,
  });
  if (CRITICAL_TYPES.has(type)) {
    const resolvedDb = db || require('../db/schema');
    try {
      resolvedDb.prepare(
        'INSERT INTO failed_emails (recipient, subject, error, type) VALUES (?, ?, ?, ?)'
      ).run(mailOptions.to, mailOptions.subject, lastErr.message, type);
    } catch (dbErr) {
      logger.error('[mailer] failed to store failed_email record', { error: dbErr.message });
    }
  }
}

async function sendOrderEmails({ order, product, buyer, farmer }, db) {
  if (!SMTP_CONFIGURED) return; // skip if not configured

  const subject = `Order #${order.id} Confirmed – ${product.name}`;
  const summary = `
Product:  ${product.name} (${product.category})
Quantity: ${order.quantity} ${product.unit}
Total:    ${order.total_price} XLM
TX Hash:  ${order.stellar_tx_hash}
Date:     ${new Date().toUTCString()}
`.trim();

  await Promise.all([
    sendWithRetry({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: buyer.email,
      subject,
      text: `Hi ${buyer.name},\n\nYour order has been confirmed!\n\n${summary}\n\nDelivery instructions: Contact the farmer (${farmer.name}) to arrange delivery.\n\nThank you for shopping at Farmers Marketplace!`,
    }, 'order_confirmation', db),
    sendWithRetry({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: farmer.email,
      subject: `New Sale #${order.id} – ${product.name}`,
      text: `Hi ${farmer.name},\n\nYou have a new sale!\n\nBuyer: ${buyer.name} (${buyer.email})\n\n${summary}\n\nPlease arrange delivery with the buyer at your earliest convenience.\n\nFarmers Marketplace`,
    }, 'order_confirmation', db),
  ]);
}

async function sendLowStockAlert({ product, farmer }) {
  if (!SMTP_CONFIGURED) return;
  await transporter.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to: farmer.email,
    subject: `⚠️ Low Stock Alert – ${product.name}`,
    text: `Hi ${farmer.name},\n\nYour product "${product.name}" is running low on stock.\n\nCurrent quantity: ${product.quantity} ${product.unit}\nThreshold: ${product.low_stock_threshold} ${product.unit}\n\nPlease restock or update your listing.\n\nFarmers Marketplace`,
  });
}

async function sendBackInStockEmail({ email, name, productName }) {
  if (!SMTP_CONFIGURED) return;
  await transporter.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to: email,
    subject: `Back in stock – ${productName}`,
    text: `Hi ${name},\n\n"${productName}" is available again on Farmers Marketplace.\n\nFarmers Marketplace`,
  });
}

async function sendStatusUpdateEmail({ order, product, buyer, newStatus }) {
  if (!SMTP_CONFIGURED) return;
  await transporter.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to: buyer.email,
    subject: `Order #${order.id} Status Update – ${newStatus.toUpperCase()}`,
    text: `Hi ${buyer.name},\n\nYour order status has been updated.\n\nOrder #${order.id}\nProduct: ${product.name}\nNew Status: ${newStatus}\n\nThank you for shopping at Farmers Marketplace!`,
  });
}

async function sendFreshnessAlert({ product, farmer, daysLeft }) {
  if (!SMTP_CONFIGURED) return;
  await transporter.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to: farmer.email,
    subject: `⚠️ Product Expiring Soon – ${product.name}`,
    text: `Hi ${farmer.name},\n\nYour product "${product.name}" is approaching its best-before date.\n\nBest Before: ${product.best_before}\nDays Left: ${daysLeft}\n\nPlease consider updating the listing or removing it from sale.\n\nFarmers Marketplace`,
  });
}

async function sendReturnEmail({ type, order, buyer, farmer, reason, txHash, rejectReason }) {
  if (!SMTP_CONFIGURED) return;
  if (type === 'filed') {
    await transporter.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: farmer.email,
      subject: `↩️ Return Request – Order #${order.id} (${order.product_name})`,
      text: `Hi ${farmer.name},\n\nBuyer ${buyer.name} has filed a return request for Order #${order.id}.\n\nReason: ${reason}\n\nPlease log in to approve or reject this request.\n\nFarmers Marketplace`,
    });
  } else if (type === 'approved') {
    await transporter.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: buyer.email,
      subject: `✅ Return Approved – Order #${order.id} (${order.product_name})`,
      text: `Hi ${buyer.name},\n\nYour return request for Order #${order.id} has been approved.\n\nRefund of ${order.total_price} XLM has been sent.\nTX Hash: ${txHash}\n\nFarmers Marketplace`,
    });
  } else if (type === 'rejected') {
    await transporter.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: buyer.email,
      subject: `❌ Return Rejected – Order #${order.id} (${order.product_name})`,
      text: `Hi ${buyer.name},\n\nYour return request for Order #${order.id} has been rejected.${rejectReason ? `\n\nReason: ${rejectReason}` : ''}\n\nFarmers Marketplace`,
    });
  }
}

async function sendProductExpiredEmail({ product, farmer }) {
  if (!SMTP_CONFIGURED) return;
  await transporter.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to: farmer.email,
    subject: `🚫 Product Deactivated – ${product.name}`,
    text: `Hi ${farmer.name},\n\nYour product "${product.name}" has been automatically deactivated because its best-before date (${product.best_before}) has passed.\n\nIf you have fresh stock, please create a new listing.\n\nFarmers Marketplace`,
  });
}

async function sendContractAlert({ to, alert }) {
  if (!SMTP_CONFIGURED) return;
  const typeLabel = alert.alert_type === 'failed_invocations' ? '⚠️ Failed Invocations' : '🚨 Large Transfer';
  await transporter.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to,
    subject: `[Contract Alert] ${typeLabel} – ${alert.contract_id}`,
    text: `Admin Alert\n\nType: ${alert.alert_type}\nContract: ${alert.contract_id}\n\n${alert.message}\n\nTime: ${alert.created_at}\n\nLog in to the admin dashboard to acknowledge this alert.\n\nFarmers Marketplace`,
  });
}

async function sendSubscriptionPaymentFailedEmail({ buyer, subscription }) {
  if (!SMTP_CONFIGURED) return;
  await transporter.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to: buyer.email,
    subject: `⚠️ Subscription Payment Failed – ${subscription.product_name}`,
    text: `Hi ${buyer.name},\n\nWe were unable to process the payment for your subscription to "${subscription.product_name}" after multiple attempts.\n\nYour subscription has been paused. Please update your payment details or contact support.\n\nFarmers Marketplace`,
  });
}

async function sendAuctionWinnerEmail({ winner, auction, txHash }) {
  if (!SMTP_CONFIGURED) return;
  await transporter.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to: winner.buyer_email,
    subject: `🏆 You won Auction #${auction.id}!`,
    text: `Hi ${winner.buyer_name},\n\nCongratulations! You won the auction for ${auction.product_name || 'the product'}.\n\nWinning Bid: ${winner.amount} XLM\nTX Hash: ${txHash}\n\nFarmers Marketplace`,
  });
}

async function sendAuctionSaleEmail({ farmer, winner, txHash }) {
  if (!SMTP_CONFIGURED) return;
  await transporter.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to: farmer.farmer_email,
    subject: `💰 Auction #${farmer.id} sold!`,
    text: `Hi ${farmer.farmer_name},\n\nYour auction has ended with a winning bid of ${winner.amount} XLM.\n\nTX Hash: ${txHash}\n\nFarmers Marketplace`,
  });
}

async function sendAuctionNoSaleEmail({ bidder, auction }) {
  if (!SMTP_CONFIGURED) return;
  await transporter.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to: bidder.email,
    subject: `Auction #${auction.id} ended — reserve not met`,
    text: `Hi ${bidder.name},\n\nAuction #${auction.id} has ended without a sale because the reserve price was not met.\n\nFarmers Marketplace`,
  });
}

async function sendDisputeOpenedEmail({ buyer, order, farmerName, farmerEmail }) {
  if (!SMTP_CONFIGURED) return;
  await Promise.all([
    transporter.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: buyer.email,
      subject: `Dispute Filed – Order #${order.id || order.order_id}`,
      text: `Hi ${buyer.name},\n\nYour dispute for Order #${order.id || order.order_id} has been filed and is under review.\n\nFarmers Marketplace`,
    }),
    transporter.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: farmerEmail,
      subject: `Dispute Opened – Order #${order.id || order.order_id}`,
      text: `Hi ${farmerName},\n\nA dispute has been filed against Order #${order.id || order.order_id} by the buyer.\n\nPlease log in to review.\n\nFarmers Marketplace`,
    }),
  ]);
}

async function sendDisputeResolvedEmail({ dispute, order, product, buyer, farmerEmail, farmerName }) {
  if (!SMTP_CONFIGURED) return;
  const subject = `Dispute Resolved – Order #${order.id}`;
  const body = `Dispute for Order #${order.id} (${product?.name || ''}) has been resolved.\n\nResolution: ${dispute.resolution}\n\nFarmers Marketplace`;
  const emails = [
    transporter.sendMail({ from: process.env.SMTP_FROM || process.env.SMTP_USER, to: buyer.email, subject, text: `Hi ${buyer.name},\n\n${body}` }),
  ];
  if (farmerEmail) {
    emails.push(transporter.sendMail({ from: process.env.SMTP_FROM || process.env.SMTP_USER, to: farmerEmail, subject, text: `Hi ${farmerName || 'Farmer'},\n\n${body}` }));
  }
  await Promise.all(emails);
}

async function sendBundleReceiptEmail({ buyer, bundle, items, totalPrice, discount, txHash }) {
  if (!SMTP_CONFIGURED) return;
  const itemLines = items.map((i) => `  - ${i.product_name} x${i.quantity}`).join('\n');
  await transporter.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to: buyer.email,
    subject: `Bundle Receipt – ${bundle.name}`,
    text: `Hi ${buyer.name},\n\nThank you for your bundle purchase!\n\nBundle: ${bundle.name}\nItems:\n${itemLines}\n\nDiscount: ${discount} XLM\nTotal Paid: ${totalPrice} XLM\nTX Hash: ${txHash}\n\nFarmers Marketplace`,
  });
}

module.exports = {
  transporter,
  sendWithRetry,
  sendOrderEmails,
  sendLowStockAlert,
  sendStatusUpdateEmail,
  sendFreshnessAlert,
  sendProductExpiredEmail,
  sendBackInStockEmail,
  sendReturnEmail,
  sendContractAlert,
  sendAuctionWinnerEmail,
  sendAuctionSaleEmail,
  sendAuctionNoSaleEmail,
  sendSubscriptionPaymentFailedEmail,
  sendDisputeOpenedEmail,
  sendDisputeResolvedEmail,
  sendBundleReceiptEmail,
};
