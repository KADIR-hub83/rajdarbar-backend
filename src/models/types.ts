import type { ObjectId } from 'mongodb';

// Common timestamps
export interface Timestamps {
  createdAt: Date;
  otpFlowId?: string;
  updatedAt?: Date;
}

// Users
export interface User {
  id: number;
  username: string;
  usernameLower: string;
  email: string | null;
  emailLower?: string | null;
  mobile: string | null;
  emailVerifiedAt: Date | null;
  mobileVerifiedAt: Date | null;
  passwordHash: string;
  status: 'pending' | 'active' | 'suspended' | 'blocked' | 'deleted';
  statusReason: string | null;
  failedLogins: number;
  lockedUntil: Date | null;
  lastLoginAt: Date | null;
  lastActiveAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
  _id?: ObjectId;
}

export interface UserProfile {
  userId: number;
  fullName: string | null;
  avatarUrl: string | null;
  preferences: {
    theme: string;
    language: string;
    notifications: {
      announcements: boolean;
      points: boolean;
      results: boolean;
    };
    privacy: {
      locationConsent: boolean;
    };
  };
  createdAt: Date;
  updatedAt: Date;
  _id?: ObjectId;
}

// Admin and role-based access control
export interface AdminRole {
  id: number;
  name: string;
  label: string;
  description: string | null;
  isSystem: boolean;
  createdAt: Date;
  _id?: ObjectId;
}

export interface AdminPermission {
  roleId: number;
  permission: string;
  _id?: ObjectId;
}

export interface Admin {
  id: number;
  name: string;
  email: string;
  emailLower: string;
  passwordHash: string;
  roleId: number;
  status: 'active' | 'suspended' | 'deleted';
  mustChangePassword: boolean;
  failedLogins: number;
  lockedUntil: Date | null;
  lastLoginAt: Date | null;
  createdBy: number | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
  _id?: ObjectId;
}

// Sessions
export interface UserSession {
  id: string;
  userId: number | null;
  adminId: number | null;
  refreshHash: string;
  prevRefreshHash: string | null;
  deviceInfo: string | null;
  userAgent: string | null;
  ip: string | null;
  usageSeconds: number;
  createdAt: Date;
  lastSeenAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  _id?: ObjectId;
}

// OTP
export interface OtpCode {
  id: number;
  userId: number | null;
  target: string;
  channel: 'sms' | 'email';
  purpose: 'verify_signup' | 'verify_contact' | 'reset_password';
  codeHash: string;
  attempts: number;
  expiresAt: Date;
  consumedAt: Date | null;
  createdAt: Date;
  _id?: ObjectId;
}

export interface PhoneOtp {
  id: number;
  phone: string;
  channel: 'sms' | 'whatsapp' | 'auto';
  deliveredVia: 'sms' | 'whatsapp' | null;
  codeHash: string;
  attempts: number;
  expiresAt: Date;
  consumedAt: Date | null;
  ip: string | null;
  createdAt: Date;
  _id?: ObjectId;
}

// Wallet and immutable ledger
export interface VirtualPointsAccount {
  userId: number;
  balance: number;
  updatedAt: Date;
  _id?: ObjectId;
}

export type LedgerKind =
  | 'signup_bonus'
  | 'promo'
  | 'coupon'
  | 'admin_award'
  | 'admin_deduct'
  | 'game_stake'
  | 'game_win'
  | 'stake_refund'
  | 'referral_reward';

export interface VirtualPointsLedger {
  id: number;
  userId: number;
  kind: LedgerKind;
  amount: number;
  balanceAfter: number;
  reason: string | null;
  adminId: number | null;
  refType: string | null;
  refId: number | null;
  createdAt: Date;
  _id?: ObjectId;
}

// Games
export interface GameCategory {
  id: number;
  name: string;
  description: string | null;
  sortOrder: number;
  createdAt: Date;
  _id?: ObjectId;
}

export interface Game {
  id: number;
  categoryId: number | null;
  name: string;
  slug: string;
  description: string | null;
  rules: string;
  status: 'draft' | 'active' | 'paused' | 'disabled';
  config: Record<string, unknown>;
  createdBy: number | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
  _id?: ObjectId;
}

export interface GameRound {
  id: number;
  gameId: number;
  status: 'open' | 'settled' | 'cancelled';
  opensAt: Date;
  closesAt: Date;
  commitment: string;
  seed: string;
  resultNumber: number | null;
  settledAt: Date | null;
  cancelReason: string | null;
  createdAt: Date;
  _id?: ObjectId;
}

export interface Prediction {
  id: number;
  userId: number;
  gameId: number;
  roundId: number;
  type: 'exact' | 'parity';
  choice: string;
  pointsStaked: number;
  status: 'pending' | 'completed' | 'cancelled';
  createdAt: Date;
  _id?: ObjectId;
}

export interface PredictionResult {
  id: number;
  predictionId: number;
  outcome: 'won' | 'lost' | 'refunded';
  resultNumber: number | null;
  pointsAwarded: number;
  ledgerId: number | null;
  createdAt: Date;
  _id?: ObjectId;
}

// Coupons
export interface Coupon {
  id: number;
  code: string;
  description: string | null;
  points: number;
  status: 'active' | 'paused';
  expiresAt: Date | null;
  maxRedemptions: number | null;
  perUserLimit: number;
  redeemedCount: number;
  createdBy: number | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
  _id?: ObjectId;
}

export interface CouponRedemption {
  id: number;
  couponId: number;
  userId: number;
  points: number;
  ledgerId: number | null;
  createdAt: Date;
  _id?: ObjectId;
}

// Notifications
export interface Notification {
  id: number;
  userId: number | null;
  type: 'announcement' | 'points' | 'result' | 'system' | 'account' | 'support';
  title: string;
  body: string;
  createdBy: number | null;
  expiresAt: Date | null;
  createdAt: Date;
  deletedAt: Date | null;
  _id?: ObjectId;
}

export interface NotificationRead {
  userId: number;
  notificationId: number;
  readAt: Date;
  _id?: ObjectId;
}

// Support
export interface SupportTicket {
  id: number;
  userId: number;
  subject: string;
  status: 'open' | 'pending' | 'resolved' | 'closed';
  priority: 'low' | 'normal' | 'high' | 'urgent';
  assignedAdminId: number | null;
  createdAt: Date;
  updatedAt: Date;
  _id?: ObjectId;
}

export interface TicketMessage {
  id: number;
  ticketId: number;
  authorType: 'user' | 'admin';
  userId: number | null;
  adminId: number | null;
  body: string;
  createdAt: Date;
  _id?: ObjectId;
}

// Audit and activity
export interface AdminActivityLog {
  id: number;
  adminId: number | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  details: Record<string, unknown>;
  ip: string | null;
  createdAt: Date;
  _id?: ObjectId;
}

export interface LoginHistory {
  id: number;
  userId: number | null;
  adminId: number | null;
  identifier: string | null;
  success: boolean;
  failureReason: string | null;
  ip: string | null;
  userAgent: string | null;
  deviceInfo: string | null;
  approxLocation: string | null;
  createdAt: Date;
  _id?: ObjectId;
}

export interface UserActivityDay {
  userId: number;
  day: string;
  seconds: number;
  events: number;
  firstSeenAt: Date;
  lastSeenAt: Date;
  _id?: ObjectId;
}

// Application settings
export interface AppSetting {
  key: string;
  value: unknown;
  updatedBy: number | null;
  updatedAt: Date;
  _id?: ObjectId;
}
