// Cashfree PG + Payouts routes. Mount: app.use(require('./cashfree'))
const express = require('express');
const crypto = require('crypto');
const router = express.Router();

const PROD = (process.env.CASHFREE_ENV || 'production') === 'production';
const PG = PROD ? 'https://api.cashfree.com/pg' : 'https://sandbox.cashfree.com/pg';
const PO = PROD ? 'https://api.cashfree.com/payout' : 'https://sandbox.cashfree.com/payout';

const pgHeaders = () => ({
  'Content-Type': 'application/json',
  'x-api-version': '2023-08-01',
  'x-client-id': process.env.CASHFREE_PG_APP_ID,
  'x-client-secret': process.env.CASHFREE_PG_SECRET,
});
// Payouts 2FA: if CASHFREE_PAYOUT_PUBLIC_KEY is set, sign every call (x-cf-signature) instead of relying on IP whitelisting
const cfSignature = () => {
  const pem = (process.env.CASHFREE_PAYOUT_PUBLIC_KEY || '').replace(/\\n/g, '\n').trim();
  if (!pem) return null;
  const data = `${process.env.CASHFREE_PAYOUT_CLIENT_ID}.${Math.floor(Date.now() / 1000)}`;
  return crypto.publicEncrypt({ key: pem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING }, Buffer.from(data)).toString('base64');
};
const poHeaders = () => {
  const sig = cfSignature();
  return {
    'Content-Type': 'application/json',
    'x-api-version': '2024-01-01',
    'x-client-id': process.env.CASHFREE_PAYOUT_CLIENT_ID,
    'x-client-secret': process.env.CASHFREE_PAYOUT_SECRET,
    ...(sig ? { 'x-cf-signature': sig } : {}),
  };
};
// Payout calls go through a static-IP proxy when PAYOUT_PROXY_URL is set (so Cashfree sees a fixed, whitelisted IP)
let proxyAgent = null;
const callPO = async (url, opts) => {
  if (!process.env.PAYOUT_PROXY_URL) return call(url, opts);
  const { fetch: ufetch, ProxyAgent } = require('undici');
  proxyAgent = proxyAgent || new ProxyAgent(process.env.PAYOUT_PROXY_URL);
  const r = await ufetch(url, { ...opts, dispatcher: proxyAgent });
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, data };
};
const call = async (url, opts) => {
  const r = await fetch(url, opts);
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, data };
};

// ---------- PAYMENT GATEWAY ----------
router.post('/api/create-order', express.json(), async (req, res) => {
  try {
    const amount = Math.round(parseFloat(req.body.amount));
    if (!amount || amount < 1) return res.status(400).json({ message: 'Minimum amount is ₹1' });
    const c = req.body.customer || {};
    const phone = String(c.phone || '').replace(/\D/g, '').slice(-10);
    const orderId = `order_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const body = {
      order_id: orderId,
      order_amount: amount,
      order_currency: req.body.currency || 'INR',
      customer_details: {
        customer_id: String(c.id || `cust_${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 50) || 'guest',
        customer_name: c.name || 'Donor',
        customer_email: c.email || 'donor@example.com',
        customer_phone: phone.length === 10 ? phone : '9999999999',
      },
      order_meta: { return_url: `${process.env.RETURN_URL || ''}?order_id={order_id}` },
      order_note: req.body.description || 'Payment',
    };
    const r = await call(`${PG}/orders`, { method: 'POST', headers: pgHeaders(), body: JSON.stringify(body) });
    if (!r.ok) return res.status(r.status).json({ message: r.data.message || 'Cashfree order failed', details: r.data });
    res.json({
      orderId: r.data.order_id,
      paymentSessionId: r.data.payment_session_id,
      amount: amount * 100, // paise, same shape the app already expects
      currency: r.data.order_currency,
    });
  } catch (e) { res.status(500).json({ message: e.message }); }
});

const fetchStatus = async (orderId) => {
  const o = await call(`${PG}/orders/${encodeURIComponent(orderId)}`, { headers: pgHeaders() });
  if (!o.ok) return null;
  let paymentId = null;
  if (o.data.order_status === 'PAID') {
    const p = await call(`${PG}/orders/${encodeURIComponent(orderId)}/payments`, { headers: pgHeaders() });
    const ok = Array.isArray(p.data) ? p.data.find((x) => x.payment_status === 'SUCCESS') : null;
    paymentId = ok ? String(ok.cf_payment_id) : null;
  }
  return { status: o.data.order_status === 'PAID' ? 'paid' : String(o.data.order_status).toLowerCase(), payment_id: paymentId, amount: o.data.order_amount };
};

router.get('/api/order/:id', async (req, res) => {
  const s = await fetchStatus(req.params.id).catch(() => null);
  if (!s) return res.status(404).json({ message: 'Order not found' });
  res.json(s);
});

// Server-side verification (replaces Razorpay signature check)
router.post('/api/verify-payment', express.json(), async (req, res) => {
  const s = await fetchStatus(req.body.orderId).catch(() => null);
  if (s && s.status === 'paid') return res.json({ success: true, paymentId: s.payment_id, amount: s.amount });
  res.json({ success: false, message: 'Payment not completed' });
});

router.get('/api/payment-return', (req, res) => res.send('Payment processed. You can return to the app.'));

// Webhook: verify signature, log. Extend to write Firestore if needed.
router.post('/api/webhook/cashfree', express.raw({ type: '*/*' }), (req, res) => {
  const sig = req.headers['x-webhook-signature'];
  const ts = req.headers['x-webhook-timestamp'];
  const expected = crypto.createHmac('sha256', process.env.CASHFREE_PG_SECRET).update(ts + req.body.toString()).digest('base64');
  if (sig !== expected) return res.status(401).end();
  console.log('Cashfree webhook:', req.body.toString());
  res.status(200).end();
});

// ---------- PAYOUTS (admin only) ----------
const requireAdmin = async (req, res, next) => {
  try {
    const token = (req.headers.authorization || '').replace('Bearer ', '');
    if (!token) return res.status(401).json({ message: 'Missing token' });
    const r = await call(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${process.env.FIREBASE_API_KEY}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken: token }),
    });
    const uid = r.data.users && r.data.users[0] && r.data.users[0].localId;
    if (!uid) return res.status(403).json({ message: 'Not authorised' });
    const admins = (process.env.ADMIN_UIDS || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (admins.length) {
      // Strict mode: only listed UIDs may move money
      if (!admins.includes(uid)) return res.status(403).json({ message: 'Not authorised' });
    } else {
      // Fallback: users/{uid}.role must be 'admin' (read with the caller's own token, so Firestore rules apply)
      const proj = process.env.FIREBASE_PROJECT_ID || 'ngo-app-54121';
      const d = await call(`https://firestore.googleapis.com/v1/projects/${proj}/databases/(default)/documents/users/${uid}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const role = d.data && d.data.fields && d.data.fields.role && d.data.fields.role.stringValue;
      if (role !== 'admin') return res.status(403).json({ message: 'Not authorised' });
    }
    next();
  } catch (e) { res.status(401).json({ message: 'Auth failed' }); }
};

router.post('/api/payouts/transfer', express.json(), requireAdmin, async (req, res) => {
  try {
    const { transferId, amount, name, accountNumber, ifsc, upiId, phone, email } = req.body;
    const amt = Number(amount);
    if (!transferId || !(amt >= 1)) return res.status(400).json({ message: 'transferId and amount required' });
    const useUpi = !accountNumber && upiId;
    const instrument = useUpi ? { vpa: upiId } : { bank_account_number: accountNumber, bank_ifsc: String(ifsc || '').toUpperCase() };
    if (!useUpi && (!accountNumber || !ifsc)) return res.status(400).json({ message: 'Bank account + IFSC or UPI required' });
    const body = {
      transfer_id: String(transferId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40),
      transfer_amount: amt,
      transfer_currency: 'INR',
      transfer_mode: useUpi ? 'upi' : 'banktransfer',
      beneficiary_details: {
        beneficiary_id: String(transferId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 50),
        beneficiary_name: name || 'Beneficiary',
        beneficiary_instrument_details: instrument,
        ...(phone ? { beneficiary_contact_details: { beneficiary_phone: String(phone).replace(/\D/g, '').slice(-10), ...(email ? { beneficiary_email: email } : {}) } } : {}),
      },
    };
    const r = await callPO(`${PO}/transfers`, { method: 'POST', headers: poHeaders(), body: JSON.stringify(body) });
    // Duplicate transfer_id = already submitted earlier (idempotent retry)
    if (!r.ok && r.data.code !== 'transfer_id_already_exists') return res.status(r.status).json({ success: false, message: r.data.message || 'Payout failed', details: r.data });
    res.json({ success: true, transferId: body.transfer_id, status: r.data.status || 'RECEIVED', cfTransferId: r.data.cf_transfer_id });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.get('/api/payouts/status/:id', requireAdmin, async (req, res) => {
  const r = await callPO(`${PO}/transfers?transfer_id=${encodeURIComponent(req.params.id)}`, { headers: poHeaders() });
  res.status(r.ok ? 200 : r.status).json(r.data);
});

router.get('/api/payouts/my-ip', requireAdmin, async (req, res) => {
  try {
    const r = await callPO('https://api.ipify.org?format=json', {});
    res.json({ viaProxy: !!process.env.PAYOUT_PROXY_URL, ip: r.data.ip });
  } catch (e) { res.status(500).json({ message: e.message }); }
});

module.exports = router;
