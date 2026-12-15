// services/paymentService.js  (Cashfree Payment Gateway)
// Export names are unchanged so existing screens keep working.
import { Platform } from 'react-native';

const API_URL = 'https://ngo-backend-production-25df.up.railway.app';
const CF_MODE = 'production';

const log = {
  info: (m, d) => __DEV__ && console.log(`🔵 ${m}`, d ?? ''),
  success: (m, d) => __DEV__ && console.log(`✅ ${m}`, d ?? ''),
  warning: (m, d) => console.log(`⚠️ ${m}`, d ?? ''),
  error: (m, d) => console.log(`❌ ${m}`, d ?? ''),
};

// ---------- backend calls ----------
const checkOrderStatus = async (orderId) => {
  try {
    const r = await fetch(`${API_URL}/api/order/${encodeURIComponent(orderId)}`);
    if (!r.ok) return null;
    return await r.json();
  } catch (e) { return null; }
};

export const createRazorpayOrder = async (amount, currency = 'INR', customer = {}) => {
  const amountInRupees = Math.round(parseFloat(amount));
  if (!amountInRupees || amountInRupees < 1) throw new Error('Minimum amount is ₹1');
  const response = await fetch(`${API_URL}/api/create-order`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount: amountInRupees, currency, customer, description: customer.description }),
  });
  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw new Error(err.message || 'Failed to create order');
  }
  const data = await response.json();
  return {
    orderId: data.orderId,
    paymentSessionId: data.paymentSessionId,
    amount: data.amount,
    currency: data.currency,
    status: 'created',
    createdAt: new Date().toISOString(),
  };
};
export const createCashfreeOrder = createRazorpayOrder;

// Server-side verification against Cashfree (no client signature involved)
export const verifyRazorpayPayment = async ({ paymentId, orderId, amount } = {}) => {
  try {
    const response = await fetch(`${API_URL}/api/verify-payment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId }),
    });
    const data = await response.json();
    if (data.success) {
      const record = {
        paymentId: data.paymentId || paymentId, orderId, signature: 'cashfree_verified',
        amount: amount ?? data.amount, status: 'verified', verifiedAt: new Date().toISOString(),
      };
      global.paymentDetails = global.paymentDetails || {};
      global.paymentDetails[record.paymentId] = record;
      global.donationHistory = global.donationHistory || [];
      global.donationHistory.push({ ...record, verified: true });
      return { success: true, message: 'Payment verified successfully', payment: record };
    }
    return { success: false, message: data.message || 'Payment verification failed' };
  } catch (error) {
    return { success: false, message: 'Verification failed', error: error.message };
  }
};
export const verifyCashfreePayment = verifyRazorpayPayment;

const buildResult = (verification, order, p) => ({
  success: true,
  paymentId: verification.payment.paymentId,
  orderId: order.orderId,
  signature: 'cashfree_verified', // screens check this field is truthy
  amount: p.amount,
  name: p.name,
  email: p.email,
  phone: p.phone,
  timestamp: new Date().toISOString(),
});

const customerOf = (p) => ({ name: p.name, email: p.email, phone: p.phone, description: p.description });

// ---------- WEB ----------
const loadCashfreeSdk = () => new Promise((resolve, reject) => {
  if (window.Cashfree) return resolve(window.Cashfree);
  const s = document.createElement('script');
  s.src = 'https://sdk.cashfree.com/js/v3/cashfree.js';
  s.async = true;
  s.onload = () => (window.Cashfree ? resolve(window.Cashfree) : reject(new Error('Cashfree SDK not loaded')));
  s.onerror = () => reject(new Error('Failed to load Cashfree SDK'));
  document.head.appendChild(s);
});

const initiateWebPayment = async (p) => {
  try {
    const order = await createRazorpayOrder(p.amount, 'INR', customerOf(p));
    const Cashfree = await loadCashfreeSdk();
    const cashfree = Cashfree({ mode: CF_MODE });
    const res = await cashfree.checkout({ paymentSessionId: order.paymentSessionId, redirectTarget: '_modal' });
    log.info('Cashfree checkout closed', res);
    // Always trust the server, not the browser result
    const verification = await verifyRazorpayPayment({ orderId: order.orderId, amount: p.amount });
    if (verification.success) return buildResult(verification, order, p);
    if (res && res.error && /cancel|closed|dismiss/i.test(res.error.message || '')) {
      return { success: false, error: 'Payment cancelled', code: 'PAYMENT_CANCELLED' };
    }
    return { success: false, error: (res && res.error && res.error.message) || 'Payment not completed' };
  } catch (e) {
    log.error('Web payment error', e.message);
    return { success: false, error: e.message || 'Payment initialization failed' };
  }
};

// ---------- NATIVE (needs a dev/production build, same as the old Razorpay SDK) ----------
const initiateNativePayment = async (p) => {
  try {
    const { CFPaymentGatewayService } = require('react-native-cashfree-pg-sdk');
    const { CFEnvironment, CFSession, CFDropCheckoutPayment, CFThemeBuilder } = require('cashfree-pg-api-contract');

    const order = await createRazorpayOrder(p.amount, 'INR', customerOf(p));

    const outcome = await new Promise((resolve) => {
      CFPaymentGatewayService.setCallback({
        onVerify: (orderID) => resolve({ ok: true, orderID }),
        onError: (error, orderID) => resolve({ ok: false, error, orderID }),
      });
      const session = new CFSession(order.paymentSessionId, order.orderId,
        CF_MODE === 'production' ? CFEnvironment.PRODUCTION : CFEnvironment.SANDBOX);
      const theme = new CFThemeBuilder()
        .setNavigationBarBackgroundColor('#FF7722')
        .setNavigationBarTextColor('#FFFFFF')
        .setPrimaryFont('Menlo').setSecondaryFont('Futura')
        .build();
      CFPaymentGatewayService.doPayment(new CFDropCheckoutPayment(session, null, theme));
    });

    // Verify on server in every case (SDK errors can still be paid orders)
    const verification = await verifyRazorpayPayment({ orderId: order.orderId, amount: p.amount });
    if (verification.success) {
      const result = buildResult(verification, order, p);
      global.payments = global.payments || [];
      global.payments.push(result);
      return result;
    }
    const msg = (outcome.error && (outcome.error.message || outcome.error.description)) || '';
    if (/cancel/i.test(msg) || /cancel/i.test((outcome.error && outcome.error.code) || '')) {
      return { success: false, error: 'Payment was cancelled', code: 'PAYMENT_CANCELLED' };
    }
    return { success: false, error: msg || 'Payment failed', code: outcome.error && outcome.error.code };
  } catch (error) {
    log.error('Native payment error', error.message);
    return { success: false, error: error.message || 'Payment failed', code: error.code };
  }
};

// ---------- state helpers / main entry ----------
export const clearPaymentState = () => {
  global.payments = [];
  global.paymentDetails = {};
  global.donationHistory = [];
  global.orders = {};
  if (typeof global.lastOrderId !== 'undefined') delete global.lastOrderId;
};

export const initiateRazorpayPayment = async (paymentData) => {
  clearPaymentState();
  return Platform.OS === 'web' ? initiateWebPayment(paymentData) : initiateNativePayment(paymentData);
};
export const initiateCashfreePayment = initiateRazorpayPayment;

export const getDonationHistory = () => global.donationHistory || [];
export const getDonationById = (paymentId) => global.paymentDetails?.[paymentId] || null;
export const getTotalDonations = () => getDonationHistory().reduce((t, d) => t + (Number(d.amount) || 0), 0);
export const getDonationCount = () => getDonationHistory().length;
export const getAllPayments = () => global.payments || [];
export const clearPaymentData = () => {
  global.payments = []; global.paymentDetails = {}; global.donationHistory = []; global.orders = {};
};
export const isProduction = () => CF_MODE === 'production';
export const getEnvironment = () => CF_MODE;
export const getRazorpayKey = () => 'cashfree';
export const hasValidKeys = () => true;

export default {
  initiateRazorpayPayment, verifyRazorpayPayment, createRazorpayOrder,
  initiateCashfreePayment, verifyCashfreePayment, createCashfreeOrder,
  getDonationHistory, getDonationById, getTotalDonations, getDonationCount,
  getAllPayments, clearPaymentData, clearPaymentState,
  isProduction, getEnvironment, getRazorpayKey, hasValidKeys,
};
