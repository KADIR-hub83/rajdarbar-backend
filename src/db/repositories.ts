import type { Document, Filter } from 'mongodb';
import { collection } from './mongo.js';

import type {
  User,
  UserProfile,
  Admin,
  AdminRole,
  AdminPermission,
  VirtualPointsAccount,
  VirtualPointsLedger,
  UserSession,
  Game,
  GameRound,
  Prediction,
  Coupon,
  AppSetting,
} from '../models/types.js';

// Typed MongoDB collections
type Stored<T> = T & Document;

export const users = () => collection<Stored<User>>('users');
export const profiles = () => collection<Stored<UserProfile>>('user_profiles');
export const admins = () => collection<Stored<Admin>>('admins');
export const adminRoles = () => collection<Stored<AdminRole>>('admin_roles');
export const adminPermissions = () =>
  collection<Stored<AdminPermission>>('admin_permissions');

export const sessions = () => collection<Stored<UserSession>>('user_sessions');

export const wallets = () =>
  collection<Stored<VirtualPointsAccount>>('virtual_points_accounts');

export const pointsLedger = () =>
  collection<Stored<VirtualPointsLedger>>('virtual_points_ledger');

export const games = () => collection<Stored<Game>>('games');
export const rounds = () => collection<Stored<GameRound>>('game_rounds');
export const predictions = () => collection<Stored<Prediction>>('predictions');

export const coupons = () => collection<Stored<Coupon>>('coupons');

export const settings = () => collection<Stored<AppSetting>>('app_settings');

// User lookups
export async function findUserById(id: number) {
  return users().findOne({ id } as Filter<Stored<User>>);
}

export async function findUserByUsername(username: string) {
  return users().findOne({
    usernameLower: username.toLowerCase(),
    deletedAt: null,
  } as Filter<Stored<User>>);
}

export async function findUserByEmail(email: string) {
  return users().findOne({
    emailLower: email.toLowerCase(),
    deletedAt: null,
  } as Filter<Stored<User>>);
}

export async function findUserByMobile(mobile: string) {
  return users().findOne({
    mobile,
    deletedAt: null,
  } as Filter<Stored<User>>);
}

// Admin lookups
export async function findAdminById(id: number) {
  return admins().findOne({ id } as Filter<Stored<Admin>>);
}

export async function findAdminByEmail(email: string) {
  return admins().findOne({
    emailLower: email.toLowerCase(),
    deletedAt: null,
  } as Filter<Stored<Admin>>);
}

// Profile and wallet lookups
export async function findProfileByUserId(userId: number) {
  return profiles().findOne({ userId } as Filter<Stored<UserProfile>>);
}

export async function findWalletByUserId(userId: number) {
  return wallets().findOne(
    { userId } as Filter<Stored<VirtualPointsAccount>>
  );
}

// Settings lookup
export async function getSetting(key: string) {
  return settings().findOne({ key } as Filter<Stored<AppSetting>>);
}
