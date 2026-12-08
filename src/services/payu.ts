
import crypto from 'node:crypto';
import { env } from '../config/env.js';

const PAYU_TEST_PAYMENT_URL = 'https://test.payu.in/_payment';
const PAYU_LIVE_PAYMENT_URL = 'https://secure.payu.in/_payment';

const PAYU_TEST_VERIFY_URL =
  'https://test.payu.in/merchant/postservice.php?form=2';

const PAYU_LIVE_VERIFY_URL =
  'https://info.payu.in/merchant/postservice.php?form=2';

const getConfig = () => {
  const key = process.env.PAYU_KEY?.trim();
  const salt = process.env.PAYU_SALT?.trim();
  const mode = process.env.PAYU_ENV?.trim() || 'test';

  if (!key || !salt) {
    throw new Error('PayU credentials are not configured');
  }

  if (mode !== 'test' && mode !== 'production') {
    throw new Error('PAYU_ENV must be test or production');
  }

  return {
    key,
    salt,
    paymentUrl:
      mode === 'production'
        ? PAYU_LIVE_PAYMENT_URL
        : PAYU_TEST_PAYMENT_URL,
    verifyUrl:
      mode === 'production'
        ? PAYU_LIVE_VERIFY_URL
        : PAYU_TEST_VERIFY_URL,
  };
};

const sha512 = (value: string) =>
  crypto.createHash('sha512').update(value).digest('hex');

const safeEqual = (a: string, b: string) => {
  const left = Buffer.from(a.toLowerCase());
  const right = Buffer.from(b.toLowerCase());

  return left.length === right.length &&
    crypto.timingSafeEqual(left, right);
};

export type PayUCheckoutInput = {
  txnid: string;
  amount: number;
  productinfo: string;
  firstname: string;
  email?: string;
  phone: string;
  surl: string;
  furl: string;
  udf1?: string;
  udf2?: string;
  udf3?: string;
  udf4?: string;
  udf5?: string;
};

export const createPayUCheckout = (input: PayUCheckoutInput) => {
  const config = getConfig();

  const fields = {
    key: config.key,
    txnid: input.txnid,
    amount: input.amount.toFixed(2),
    productinfo: input.productinfo,
    firstname: input.firstname,
    email: input.email || '',
    phone: input.phone,
    surl: input.surl,
    furl: input.furl,
    udf1: input.udf1 || '',
    udf2: input.udf2 || '',
    udf3: input.udf3 || '',
    udf4: input.udf4 || '',
    udf5: input.udf5 || '',
  };

  const hashString = [
    fields.key,
    fields.txnid,
    fields.amount,
    fields.productinfo,
    fields.firstname,
    fields.email,
    fields.udf1,
    fields.udf2,
    fields.udf3,
    fields.udf4,
    fields.udf5,
    '',
    '',
    '',
    '',
    '',
    config.salt,
  ].join('|');

  return {
    paymentUrl: config.paymentUrl,
    fields: {
      ...fields,
      hash: sha512(hashString),
    },
  };
};

export type PayUCallback = Record<string, unknown>;

export const verifyPayUResponseHash = (body: PayUCallback) => {
  const config = getConfig();

  const status = String(body.status || '');
  const email = String(body.email || '');
  const firstname = String(body.firstname || '');
  const productinfo = String(body.productinfo || '');
  const amount = String(body.amount || '');
  const txnid = String(body.txnid || '');
  const key = String(body.key || '');

  if (
    !status ||
    !txnid ||
    !amount ||
    !key ||
    key !== config.key ||
    !body.hash
  ) {
    return false;
  }

  const reverse = [
    config.salt,
    status,
    '',
    '',
    '',
    '',
    '',
    String(body.udf5 || ''),
    String(body.udf4 || ''),
    String(body.udf3 || ''),
    String(body.udf2 || ''),
    String(body.udf1 || ''),
    email,
    firstname,
    productinfo,
    amount,
    txnid,
    key,
  ].join('|');

  return safeEqual(
    sha512(reverse),
    String(body.hash),
  );
};

export const verifyPayUTransaction = async (txnid: string) => {
  const config = getConfig();

  const hash = sha512(
    `${config.key}|verify_payment|${txnid}|${config.salt}`,
  );

  const form = new URLSearchParams({
    key: config.key,
    command: 'verify_payment',
    var1: txnid,
    hash,
  });

  const response = await fetch(config.verifyUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
    signal: AbortSignal.timeout(15000),
  });

  if (!response.ok) {
    throw new Error(`PayU verification failed: HTTP ${response.status}`);
  }

  const result = await response.json() as {
    status?: number;
    msg?: string;
    transaction_details?: Record<string, {
      status?: string;
      unmappedstatus?: string;
      txnid?: string;
      amount?: string;
      mihpayid?: string;
    }>;
  };

  const transaction = result.transaction_details?.[txnid];

  return {
    verified: result.status === 1 &&
      transaction?.status?.toLowerCase() === 'success',
    txnid: transaction?.txnid || txnid,
    amount: transaction?.amount || null,
    mihpayid: transaction?.mihpayid || null,
    status: transaction?.status || 'unknown',
    rawStatus: transaction?.unmappedstatus || null,
  };
};
