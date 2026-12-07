// import { MongoClient, Db, Collection, Document, ClientSession } from 'mongodb';
// import { env } from '../config/env.js';

// const client = new MongoClient(env.MONGODB_URI, {
//   maxPoolSize: 10,
//   minPoolSize: 1,
//   serverSelectionTimeoutMS: 10000,
// });

// let database: Db | null = null;

// export async function connectMongo(): Promise<Db> {
//   if (database) return database;

//   await client.connect();

//   database = client.db(env.MONGODB_DB);

//   await database.command({ ping: 1 });

//   console.log(`MongoDB connected | Database: ${env.MONGODB_DB}`);

//   await initializeMongoIndexes(database);

//   return database;
// }

// export function getMongo(): Db {
//   if (!database) {
//     throw new Error('MongoDB not connected. Call connectMongo() first.');
//   }

//   return database;
// }

// export function collection<T extends Document = Document>(
//   name: string
// ): Collection<T> {
//   return getMongo().collection<T>(name);
// }

// export async function closeMongo(): Promise<void> {
//   database = null;
//   await client.close();
// }

// async function initializeMongoIndexes(db: Db): Promise<void> {
//   // Users
//   await db.collection('users').createIndex(
//     { usernameLower: 1 },
//     { unique: true, partialFilterExpression: { deletedAt: null } }
//   );

//   await db.collection('users').createIndex(
//     { emailLower: 1 },
//     {
//       unique: true,
//       partialFilterExpression: {
//         emailLower: { $type: 'string' },
//         deletedAt: null,
//       },
//     }
//   );

//   await db.collection('users').createIndex(
//     { mobile: 1 },
//     {
//       unique: true,
//       partialFilterExpression: {
//         mobile: { $type: 'string' },
//         deletedAt: null,
//       },
//     }
//   );

//   await db.collection('users').createIndex({ status: 1 });
//   await db.collection('users').createIndex({ createdAt: -1 });
//   await db.collection('users').createIndex({ lastActiveAt: -1 });

//   // User profiles and wallets
//   await db.collection('user_profiles').createIndex(
//     { userId: 1 },
//     { unique: true }
//   );

//   await db.collection('virtual_points_accounts').createIndex(
//     { userId: 1 },
//     { unique: true }
//   );

//   // Immutable points ledger
//   await db.collection('virtual_points_ledger').createIndex(
//     { userId: 1, id: -1 }
//   );

//   await db.collection('virtual_points_ledger').createIndex(
//     { kind: 1, createdAt: -1 }
//   );

//   // OTP
//   await db.collection('otp_codes').createIndex(
//     { target: 1, purpose: 1, createdAt: -1 }
//   );

//   await db.collection('phone_otps').createIndex(
//     { phone: 1, createdAt: -1 }
//   );

//   // Sessions
//   await db.collection('user_sessions').createIndex(
//     { id: 1 },
//     { unique: true }
//   );

//   await db.collection('user_sessions').createIndex(
//     { userId: 1, revokedAt: 1 }
//   );

//   await db.collection('user_sessions').createIndex(
//     { adminId: 1, revokedAt: 1 }
//   );

//   // Admin RBAC
//   await db.collection('admin_roles').createIndex(
//     { name: 1 },
//     { unique: true }
//   );

//   await db.collection('admin_permissions').createIndex(
//     { roleId: 1, permission: 1 },
//     { unique: true }
//   );

//   await db.collection('admins').createIndex(
//     { emailLower: 1 },
//     {
//       unique: true,
//       partialFilterExpression: { deletedAt: null },
//     }
//   );

//   // Games
//   await db.collection('games').createIndex(
//     { slug: 1 },
//     {
//       unique: true,
//       partialFilterExpression: { deletedAt: null },
//     }
//   );

//   await db.collection('game_rounds').createIndex(
//     { gameId: 1, status: 1 }
//   );

//   // Guarantee only one open round per game.
//   await db.collection('game_rounds').createIndex(
//     { gameId: 1 },
//     {
//       unique: true,
//       partialFilterExpression: { status: 'open' },
//     }
//   );

//   await db.collection('game_rounds').createIndex(
//     { closesAt: 1, status: 1 }
//   );

//   await db.collection('game_rounds').createIndex(
//     { gameId: 1, id: -1 }
//   );

//   await db.collection('predictions').createIndex(
//     { userId: 1, id: -1 }
//   );

//   await db.collection('predictions').createIndex({ roundId: 1 });
//   await db.collection('predictions').createIndex({ gameId: 1, createdAt: -1 });

//   // Analytics: prediction date-range queries and pending status counts.
//   await db.collection('predictions').createIndex({ createdAt: -1 });
//   await db.collection('predictions').createIndex({ status: 1, createdAt: -1 });

//   // Guarantee one result record per prediction.
//   await db.collection('prediction_results').createIndex(
//     { predictionId: 1 },
//     { unique: true }
//   );

//   await db.collection('prediction_results').createIndex(
//     { createdAt: -1 }
//   );

//   // Analytics: won/lost outcome counts.
//   await db.collection('prediction_results').createIndex({ outcome: 1 });

//   // Market bids (Single Digit, Jodi, Pana ... placed from the app)
//   await db.collection('market_bids').createIndex({ userId: 1, id: -1 });
//   await db.collection('market_bids').createIndex({ marketId: 1, createdAt: -1 });
//   await db.collection('market_bids').createIndex({ createdAt: -1 });
//   await db.collection('market_bids').createIndex({ batchId: 1 });
//   await db.collection('market_bids').createIndex({
//     marketId: 1, gameType: 1, session: 1, number: 1,
//   });

//   // Coupons
//   await db.collection('coupons').createIndex(
//     { code: 1 },
//     {
//       unique: true,
//       partialFilterExpression: { deletedAt: null },
//     }
//   );

//   await db.collection('coupon_redemptions').createIndex(
//     { couponId: 1, userId: 1 }
//   );

//   // Notifications
//   await db.collection('notifications').createIndex(
//     { userId: 1, id: -1 }
//   );

//   await db.collection('notification_reads').createIndex(
//     { userId: 1, notificationId: 1 },
//     { unique: true }
//   );

//   // Support
//   await db.collection('support_tickets').createIndex(
//     { userId: 1, id: -1 }
//   );

//   await db.collection('ticket_messages').createIndex(
//     { ticketId: 1, id: 1 }
//   );

//   // Activity and audit
//   await db.collection('login_history').createIndex(
//     { userId: 1, createdAt: -1 }
//   );

//   // Analytics: successful user activity grouped by hour.
//   await db.collection('login_history').createIndex({
//     success: 1,
//     createdAt: -1,
//     userId: 1,
//   });

//   await db.collection('login_history').createIndex(
//     { adminId: 1, createdAt: -1 }
//   );

//   await db.collection('admin_activity_logs').createIndex(
//     { adminId: 1, createdAt: -1 }
//   );

//   await db.collection('user_activity_days').createIndex(
//     { userId: 1, day: 1 },
//     { unique: true }
//   );

//   // Analytics: date-range activity reports grouped by user.
//   await db.collection('user_activity_days').createIndex({ day: 1, userId: 1 });

//   // Support dashboard: open and pending ticket counts.
//   await db.collection('support_tickets').createIndex({ status: 1 });

//   // Settings
//   await db.collection('app_settings').createIndex(
//     { key: 1 },
//     { unique: true }
//   );

//     // Subscription plans
//   await db.collection('subscription_plans').createIndex(
//     { slug: 1 },
//     {
//       unique: true,
//       partialFilterExpression: { deletedAt: null },
//     }
//   );

//   await db.collection('subscription_plans').createIndex({
//     isActive: 1,
//     sortOrder: 1,
//   });

//   // Subscription payments
//   await db.collection('subscription_payments').createIndex(
//     { txnid: 1 },
//     { unique: true }
//   );

//   await db.collection('subscription_payments').createIndex({
//     userId: 1,
//     createdAt: -1,
//   });

//   await db.collection('subscription_payments').createIndex({
//     status: 1,
//     createdAt: -1,
//   });

//   // Subscription entitlements
//   await db.collection('subscription_entitlements').createIndex(
//     { paymentId: 1 },
//     { unique: true }
//   );

//   await db.collection('subscription_entitlements').createIndex({
//     userId: 1,
//     expiresAt: -1,
//   });
//   // Fast user-specific bid history with status filters.
// await db.collection('market_bids').createIndex({
//   userId: 1,
//   status: 1,
//   id: -1,
// });

// await db.collection('market_bids').createIndex({
//   userId: 1,
//   marketId: 1,
//   status: 1,
//   id: -1,
// });

// await db.collection('market_bids').createIndex({
//   userId: 1,
//   createdAt: -1,
//   id: -1,
// });
//   // Chart rates (admin-configurable, shared public snapshot is cached in Redis)
//   await db.collection('chart_rates').createIndex({ key: 1 }, { unique: true });
//   await db.collection('chart_rates').createIndex({ enabled: 1, sortOrder: 1 });
//   await db.collection('chart_rate_history').createIndex({ id: -1 }, { unique: true });
//   await db.collection('chart_rate_history').createIndex({ version: -1 });

//     // Payout: payment methods
//   await db.collection('payment_methods').createIndex({ id: 1 }, { unique: true });
//   await db.collection('payment_methods').createIndex({ userId: 1, deletedAt: 1 });
//   await db.collection('payment_methods').createIndex({ status: 1, createdAt: -1 });

//   // Payout: withdrawals
//   await db.collection('withdrawals').createIndex({ id: 1 }, { unique: true });
//   await db.collection('withdrawals').createIndex({ userId: 1, id: -1 });
//   await db.collection('withdrawals').createIndex({ status: 1, createdAt: -1 });
//   await db.collection('withdrawals').createIndex(
//     { utr: 1 },
//     { unique: true, partialFilterExpression: { utr: { $type: 'string' } } }
//   );

//     // Wallet deposits
//   await db.collection('deposits').createIndex({ id: 1 }, { unique: true });
//   await db.collection('deposits').createIndex({ txnid: 1 }, { unique: true });
//   await db.collection('deposits').createIndex({ userId: 1, id: -1 });
//   await db.collection('deposits').createIndex({ status: 1, createdAt: -1 });

//   // Wallet ledger: same payment do baar credit na ho
//   await db.collection('wallet_ledger').createIndex({ id: 1 }, { unique: true });
//   await db.collection('wallet_ledger').createIndex({ refType: 1, refId: 1 }, { unique: true });
//   await db.collection('wallet_ledger').createIndex({ userId: 1, id: -1 });


//   // Atomic numeric ID counter: MongoDB already has a unique _id index.

//   console.log('MongoDB indexes initialized');
// }

// // Atomic numeric IDs (compatible with existing API numeric IDs)
// export async function nextId(counterName: string): Promise<number> {
//   const counter = await collection<{ _id: string; value: number }>(
//     'id_counters'
//   ).findOneAndUpdate(
//     { _id: counterName },
//     { $inc: { value: 1 } },
//     { upsert: true, returnDocument: 'after' }
//   );

//   if (!counter || !Number.isSafeInteger(counter.value)) {
//     throw new Error(`Invalid numeric ID counter: ${counterName}`);
//   }

//   return counter.value;
// }

// // MongoDB transaction helper
// export async function withMongoTransaction<T>(
//   fn: (session: ClientSession) => Promise<T>
// ): Promise<T> {
//   const session = client.startSession();

//   try {
//     let result!: T;

//     await session.withTransaction(async () => {
//       result = await fn(session);
//       return result;
//     });

//     return result;
//   } finally {
//     await session.endSession();
//   }
// }

// // MongoDB duplicate-key error detection
// export function isMongoDuplicateKey(error: unknown): boolean {
//   return (error as { code?: number })?.code === 11000;
// }




























import { MongoClient, Db, Collection, Document, ClientSession } from 'mongodb';
import { env } from '../config/env.js';

const client = new MongoClient(env.MONGODB_URI, {
  maxPoolSize: 10,
  minPoolSize: 1,
  serverSelectionTimeoutMS: 10000,
});

let database: Db | null = null;

export async function connectMongo(): Promise<Db> {
  if (database) return database;

  await client.connect();

  database = client.db(env.MONGODB_DB);

  await database.command({ ping: 1 });

  console.log(`MongoDB connected | Database: ${env.MONGODB_DB}`);

  await initializeMongoIndexes(database);

  return database;
}

export function getMongo(): Db {
  if (!database) {
    throw new Error('MongoDB not connected. Call connectMongo() first.');
  }

  return database;
}

export function collection<T extends Document = Document>(
  name: string
): Collection<T> {
  return getMongo().collection<T>(name);
}

export async function closeMongo(): Promise<void> {
  database = null;
  await client.close();
}

async function initializeMongoIndexes(db: Db): Promise<void> {
  // Users
  await db.collection('users').createIndex(
    { usernameLower: 1 },
    { unique: true, partialFilterExpression: { deletedAt: null } }
  );

  await db.collection('users').createIndex(
    { emailLower: 1 },
    {
      unique: true,
      partialFilterExpression: {
        emailLower: { $type: 'string' },
        deletedAt: null,
      },
    }
  );

  await db.collection('users').createIndex(
    { mobile: 1 },
    {
      unique: true,
      partialFilterExpression: {
        mobile: { $type: 'string' },
        deletedAt: null,
      },
    }
  );

  await db.collection('users').createIndex({ status: 1 });
  await db.collection('users').createIndex({ createdAt: -1 });
  await db.collection('users').createIndex({ lastActiveAt: -1 });

  // User profiles and wallets
  await db.collection('user_profiles').createIndex(
    { userId: 1 },
    { unique: true }
  );

  await db.collection('virtual_points_accounts').createIndex(
    { userId: 1 },
    { unique: true }
  );

  // Immutable points ledger
  await db.collection('virtual_points_ledger').createIndex(
    { userId: 1, id: -1 }
  );

  await db.collection('virtual_points_ledger').createIndex(
    { kind: 1, createdAt: -1 }
  );

  // Deposits + wallet idempotency
  await db.collection('deposits').createIndex(
    { id: 1 },
    { unique: true }
  );

  await db.collection('deposits').createIndex(
    { txnid: 1 },
    { unique: true }
  );

  await db.collection('deposits').createIndex(
    { userId: 1, id: -1 }
  );

  await db.collection('deposits').createIndex(
    { status: 1, createdAt: -1 }
  );

  // Prevent duplicate deposit credits in virtual points ledger
  await db.collection('virtual_points_ledger').createIndex(
    { ref: 1 },
    {
      unique: true,
      partialFilterExpression: {
        kind: 'deposit',
        ref: { $type: 'string' },
      },
    }
  );

  // OTP
  await db.collection('otp_codes').createIndex(
    { target: 1, purpose: 1, createdAt: -1 }
  );

  await db.collection('phone_otps').createIndex(
    { phone: 1, createdAt: -1 }
  );

  // Sessions
  await db.collection('user_sessions').createIndex(
    { id: 1 },
    { unique: true }
  );

  await db.collection('user_sessions').createIndex(
    { userId: 1, revokedAt: 1 }
  );

  await db.collection('user_sessions').createIndex(
    { adminId: 1, revokedAt: 1 }
  );

  // Admin RBAC
  await db.collection('admin_roles').createIndex(
    { name: 1 },
    { unique: true }
  );

  await db.collection('admin_permissions').createIndex(
    { roleId: 1, permission: 1 },
    { unique: true }
  );

  await db.collection('admins').createIndex(
    { emailLower: 1 },
    {
      unique: true,
      partialFilterExpression: { deletedAt: null },
    }
  );

  // Games
  await db.collection('games').createIndex(
    { slug: 1 },
    {
      unique: true,
      partialFilterExpression: { deletedAt: null },
    }
  );

  await db.collection('game_rounds').createIndex(
    { gameId: 1, status: 1 }
  );

  // Guarantee only one open round per game.
  await db.collection('game_rounds').createIndex(
    { gameId: 1 },
    {
      unique: true,
      partialFilterExpression: { status: 'open' },
    }
  );

  await db.collection('game_rounds').createIndex(
    { closesAt: 1, status: 1 }
  );

  await db.collection('game_rounds').createIndex(
    { gameId: 1, id: -1 }
  );

  await db.collection('predictions').createIndex(
    { userId: 1, id: -1 }
  );

  await db.collection('predictions').createIndex({ roundId: 1 });

  await db.collection('predictions').createIndex({
    gameId: 1,
    createdAt: -1,
  });

  // Analytics: prediction date-range queries and pending status counts.
  await db.collection('predictions').createIndex({ createdAt: -1 });

  await db.collection('predictions').createIndex({
    status: 1,
    createdAt: -1,
  });

  // Guarantee one result record per prediction.
  await db.collection('prediction_results').createIndex(
    { predictionId: 1 },
    { unique: true }
  );

  await db.collection('prediction_results').createIndex(
    { createdAt: -1 }
  );

  // Analytics: won/lost outcome counts.
  await db.collection('prediction_results').createIndex({ outcome: 1 });

  // Market bids (Single Digit, Jodi, Pana ... placed from the app)
  await db.collection('market_bids').createIndex({
    userId: 1,
    id: -1,
  });

  await db.collection('market_bids').createIndex({
    marketId: 1,
    createdAt: -1,
  });

  await db.collection('market_bids').createIndex({ createdAt: -1 });

  await db.collection('market_bids').createIndex({ batchId: 1 });

  await db.collection('market_bids').createIndex({
    marketId: 1,
    gameType: 1,
    session: 1,
    number: 1,
  });

  // Coupons
  await db.collection('coupons').createIndex(
    { code: 1 },
    {
      unique: true,
      partialFilterExpression: { deletedAt: null },
    }
  );

  await db.collection('coupon_redemptions').createIndex({
    couponId: 1,
    userId: 1,
  });

  // Notifications
  await db.collection('notifications').createIndex({
    userId: 1,
    id: -1,
  });

  await db.collection('notification_reads').createIndex(
    { userId: 1, notificationId: 1 },
    { unique: true }
  );

  // Support
  await db.collection('support_tickets').createIndex({
    userId: 1,
    id: -1,
  });

  await db.collection('ticket_messages').createIndex({
    ticketId: 1,
    id: 1,
  });

  // Activity and audit
  await db.collection('login_history').createIndex({
    userId: 1,
    createdAt: -1,
  });

  // Analytics: successful user activity grouped by hour.
  await db.collection('login_history').createIndex({
    success: 1,
    createdAt: -1,
    userId: 1,
  });

  await db.collection('login_history').createIndex({
    adminId: 1,
    createdAt: -1,
  });

  await db.collection('admin_activity_logs').createIndex({
    adminId: 1,
    createdAt: -1,
  });

  await db.collection('user_activity_days').createIndex(
    { userId: 1, day: 1 },
    { unique: true }
  );

  // Analytics: date-range activity reports grouped by user.
  await db.collection('user_activity_days').createIndex({
    day: 1,
    userId: 1,
  });

  // Support dashboard: open and pending ticket counts.
  await db.collection('support_tickets').createIndex({ status: 1 });

  // Settings
  await db.collection('app_settings').createIndex(
    { key: 1 },
    { unique: true }
  );

  // Subscription plans
  await db.collection('subscription_plans').createIndex(
    { slug: 1 },
    {
      unique: true,
      partialFilterExpression: { deletedAt: null },
    }
  );

  await db.collection('subscription_plans').createIndex({
    isActive: 1,
    sortOrder: 1,
  });

  // Subscription payments
  await db.collection('subscription_payments').createIndex(
    { txnid: 1 },
    { unique: true }
  );

  await db.collection('subscription_payments').createIndex({
    userId: 1,
    createdAt: -1,
  });

  await db.collection('subscription_payments').createIndex({
    status: 1,
    createdAt: -1,
  });

  // Subscription entitlements
  await db.collection('subscription_entitlements').createIndex(
    { paymentId: 1 },
    { unique: true }
  );

  await db.collection('subscription_entitlements').createIndex({
    userId: 1,
    expiresAt: -1,
  });

  // Fast user-specific bid history with status filters.
  await db.collection('market_bids').createIndex({
    userId: 1,
    status: 1,
    id: -1,
  });

  await db.collection('market_bids').createIndex({
    userId: 1,
    marketId: 1,
    status: 1,
    id: -1,
  });

  await db.collection('market_bids').createIndex({
    userId: 1,
    createdAt: -1,
    id: -1,
  });

  // Chart rates (admin-configurable, shared public snapshot is cached in Redis)
  await db.collection('chart_rates').createIndex(
    { key: 1 },
    { unique: true }
  );

  await db.collection('chart_rates').createIndex({
    enabled: 1,
    sortOrder: 1,
  });

  await db.collection('chart_rate_history').createIndex(
    { id: -1 },
    { unique: true }
  );

  await db.collection('chart_rate_history').createIndex({ version: -1 });

  // Payout: payment methods
  await db.collection('payment_methods').createIndex(
    { id: 1 },
    { unique: true }
  );

  await db.collection('payment_methods').createIndex({
    userId: 1,
    deletedAt: 1,
  });

  await db.collection('payment_methods').createIndex({
    status: 1,
    createdAt: -1,
  });

  // Payout: withdrawals
  await db.collection('withdrawals').createIndex(
    { id: 1 },
    { unique: true }
  );

  await db.collection('withdrawals').createIndex({
    userId: 1,
    id: -1,
  });

  await db.collection('withdrawals').createIndex({
    status: 1,
    createdAt: -1,
  });

  await db.collection('withdrawals').createIndex(
    { utr: 1 },
    {
      unique: true,
      partialFilterExpression: { utr: { $type: 'string' } },
    }
  );

  // Wallet deposits
  await db.collection('deposits').createIndex(
    { id: 1 },
    { unique: true }
  );

  await db.collection('deposits').createIndex(
    { txnid: 1 },
    { unique: true }
  );

  await db.collection('deposits').createIndex({
    userId: 1,
    id: -1,
  });

  await db.collection('deposits').createIndex({
    status: 1,
    createdAt: -1,
  });

  // Wallet ledger: same payment do baar credit na ho
  await db.collection('wallet_ledger').createIndex(
    { id: 1 },
    { unique: true }
  );

  await db.collection('wallet_ledger').createIndex(
    { refType: 1, refId: 1 },
    { unique: true }
  );

  await db.collection('wallet_ledger').createIndex({
    userId: 1,
    id: -1,
  });

  // Referral profiles
await db.collection('referral_profiles').createIndex(
  { userId: 1 },
  { unique: true },
);

await db.collection('referral_profiles').createIndex(
  { referralCode: 1 },
  { unique: true },
);

// One referral attribution per invited user
await db.collection('referral_events').createIndex(
  { referredUserId: 1 },
  { unique: true },
);

await db.collection('referral_events').createIndex(
  { id: 1 },
  { unique: true },
);

await db.collection('referral_events').createIndex(
  { referrerId: 1, status: 1, createdAt: -1 },
);

// Idempotent referral reward claim records
await db.collection('referral_reward_claims').createIndex(
  { eventId: 1, userId: 1, rewardType: 1 },
  { unique: true },
);

  // Atomic numeric ID counter: MongoDB already has a unique _id index.

  console.log('MongoDB indexes initialized');
}

// Atomic numeric IDs (compatible with existing API numeric IDs)
export async function nextId(counterName: string): Promise<number> {
  const counter = await collection<{ _id: string; value: number }>(
    'id_counters'
  ).findOneAndUpdate(
    { _id: counterName },
    { $inc: { value: 1 } },
    { upsert: true, returnDocument: 'after' }
  );

  if (!counter || !Number.isSafeInteger(counter.value)) {
    throw new Error(`Invalid numeric ID counter: ${counterName}`);
  }

  return counter.value;
}

// MongoDB transaction helper
export async function withMongoTransaction<T>(
  fn: (session: ClientSession) => Promise<T>
): Promise<T> {
  const session = client.startSession();

  try {
    let result!: T;

    await session.withTransaction(async () => {
      result = await fn(session);
      return result;
    });

    return result;
  } finally {
    await session.endSession();
  }
}

// MongoDB duplicate-key error detection
export function isMongoDuplicateKey(error: unknown): boolean {
  return (error as { code?: number })?.code === 11000;
}
