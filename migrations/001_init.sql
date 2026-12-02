-- Points platform schema. Virtual, non-redeemable points only.

CREATE FUNCTION set_updated_at() RETURNS trigger AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END $$ LANGUAGE plpgsql;

CREATE FUNCTION forbid_mutation() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION '% on % is not allowed: table is append-only', TG_OP, TG_TABLE_NAME USING ERRCODE = '23000'; END $$ LANGUAGE plpgsql;

-- ───────── Users ─────────
CREATE TABLE users (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  username text NOT NULL,
  email text,
  mobile text,
  email_verified_at timestamptz,
  mobile_verified_at timestamptz,
  password_hash text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','suspended','blocked','deleted')),
  status_reason text,
  failed_logins int NOT NULL DEFAULT 0,
  locked_until timestamptz,
  last_login_at timestamptz,
  last_active_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT users_has_contact CHECK (email IS NOT NULL OR mobile IS NOT NULL OR status = 'deleted'),
  CONSTRAINT users_mobile_fmt CHECK (mobile IS NULL OR mobile ~ '^\+[1-9][0-9]{7,14}$')
);
CREATE UNIQUE INDEX users_username_uq ON users (lower(username)) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX users_email_uq ON users (lower(email)) WHERE deleted_at IS NULL AND email IS NOT NULL;
CREATE UNIQUE INDEX users_mobile_uq ON users (mobile) WHERE deleted_at IS NULL AND mobile IS NOT NULL;
CREATE INDEX users_created_idx ON users (created_at);
CREATE INDEX users_last_active_idx ON users (last_active_at);
CREATE INDEX users_status_idx ON users (status);
CREATE TRIGGER users_upd BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE user_profiles (
  user_id bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  full_name text,
  avatar_url text,
  preferences jsonb NOT NULL DEFAULT '{"theme":"system","language":"en","notifications":{"announcements":true,"points":true,"results":true},"privacy":{"location_consent":false}}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER user_profiles_upd BEFORE UPDATE ON user_profiles FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ───────── Admins & RBAC ─────────
CREATE TABLE admin_roles (
  id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL UNIQUE CHECK (name ~ '^[a-z][a-z0-9_]{1,40}$'),
  label text NOT NULL,
  description text,
  is_system boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE admin_permissions (
  role_id int NOT NULL REFERENCES admin_roles(id) ON DELETE CASCADE,
  permission text NOT NULL,
  PRIMARY KEY (role_id, permission)
);
CREATE TABLE admins (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL,
  email text NOT NULL,
  password_hash text NOT NULL,
  role_id int NOT NULL REFERENCES admin_roles(id),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','deleted')),
  must_change_password boolean NOT NULL DEFAULT false,
  failed_logins int NOT NULL DEFAULT 0,
  locked_until timestamptz,
  last_login_at timestamptz,
  created_by bigint REFERENCES admins(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE UNIQUE INDEX admins_email_uq ON admins (lower(email)) WHERE deleted_at IS NULL;
CREATE TRIGGER admins_upd BEFORE UPDATE ON admins FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE admin_activity_logs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  admin_id bigint REFERENCES admins(id),
  action text NOT NULL,
  target_type text,
  target_id text,
  details jsonb NOT NULL DEFAULT '{}',
  ip text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX admin_logs_admin_idx ON admin_activity_logs (admin_id, created_at DESC);
CREATE INDEX admin_logs_created_idx ON admin_activity_logs (created_at DESC);
CREATE INDEX admin_logs_target_idx ON admin_activity_logs (target_type, target_id);
CREATE TRIGGER admin_logs_immutable BEFORE UPDATE OR DELETE ON admin_activity_logs FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- ───────── Sessions, logins, OTP, activity ─────────
CREATE TABLE user_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id bigint REFERENCES users(id) ON DELETE CASCADE,
  admin_id bigint REFERENCES admins(id) ON DELETE CASCADE,
  refresh_hash text NOT NULL,
  prev_refresh_hash text,
  device_info text,
  user_agent text,
  ip text,
  usage_seconds int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CONSTRAINT session_one_subject CHECK (num_nonnulls(user_id, admin_id) = 1)
);
CREATE INDEX sessions_user_idx ON user_sessions (user_id) WHERE revoked_at IS NULL;
CREATE INDEX sessions_admin_idx ON user_sessions (admin_id) WHERE revoked_at IS NULL;

CREATE TABLE login_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint REFERENCES users(id) ON DELETE CASCADE,
  admin_id bigint REFERENCES admins(id) ON DELETE CASCADE,
  identifier text,
  success boolean NOT NULL,
  failure_reason text,
  ip text,
  user_agent text,
  device_info text,
  approx_location text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX login_history_user_idx ON login_history (user_id, created_at DESC);
CREATE INDEX login_history_admin_idx ON login_history (admin_id, created_at DESC);
CREATE INDEX login_history_created_idx ON login_history (created_at);

CREATE TABLE otp_codes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint REFERENCES users(id) ON DELETE CASCADE,
  target text NOT NULL,
  channel text NOT NULL CHECK (channel IN ('sms','email')),
  purpose text NOT NULL CHECK (purpose IN ('verify_signup','verify_contact','reset_password')),
  code_hash text NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX otp_lookup_idx ON otp_codes (target, purpose, created_at DESC);

CREATE TABLE user_activity_days (
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day date NOT NULL,
  seconds int NOT NULL DEFAULT 0,
  events int NOT NULL DEFAULT 0,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, day)
);
CREATE INDEX activity_days_day_idx ON user_activity_days (day);

-- ───────── Games ─────────
CREATE TABLE game_categories (
  id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL UNIQUE,
  description text,
  sort_order int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE games (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  category_id int REFERENCES game_categories(id) ON DELETE RESTRICT,
  name text NOT NULL,
  slug text NOT NULL,
  description text,
  rules text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','paused','disabled')),
  config jsonb NOT NULL,
  created_by bigint REFERENCES admins(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE UNIQUE INDEX games_slug_uq ON games (slug) WHERE deleted_at IS NULL;
CREATE INDEX games_status_idx ON games (status) WHERE deleted_at IS NULL;
CREATE TRIGGER games_upd BEFORE UPDATE ON games FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- A round has a published commitment (sha256 of a secret seed). The seed is revealed at settlement,
-- and the winning number is derived from it, so results can be independently verified.
CREATE TABLE game_rounds (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  game_id bigint NOT NULL REFERENCES games(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','settled','cancelled')),
  opens_at timestamptz NOT NULL DEFAULT now(),
  closes_at timestamptz NOT NULL,
  commitment text NOT NULL,
  seed text NOT NULL,
  result_number int,
  settled_at timestamptz,
  cancel_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT round_settled_has_result CHECK (status <> 'settled' OR (result_number IS NOT NULL AND settled_at IS NOT NULL))
);
CREATE UNIQUE INDEX one_open_round_per_game ON game_rounds (game_id) WHERE status = 'open';
CREATE INDEX rounds_game_idx ON game_rounds (game_id, id DESC);
CREATE INDEX rounds_due_idx ON game_rounds (closes_at) WHERE status = 'open';

CREATE TABLE predictions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users(id),
  game_id bigint NOT NULL REFERENCES games(id),
  round_id bigint NOT NULL REFERENCES game_rounds(id),
  type text NOT NULL CHECK (type IN ('exact','parity')),
  choice text NOT NULL,
  points_staked int NOT NULL CHECK (points_staked > 0),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','completed','cancelled')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX predictions_user_idx ON predictions (user_id, id DESC);
CREATE INDEX predictions_round_idx ON predictions (round_id);
CREATE INDEX predictions_game_idx ON predictions (game_id, created_at);
CREATE INDEX predictions_created_idx ON predictions (created_at);

CREATE TABLE virtual_points_accounts (
  user_id bigint PRIMARY KEY REFERENCES users(id),
  balance bigint NOT NULL DEFAULT 0 CHECK (balance >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE virtual_points_ledger (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users(id),
  kind text NOT NULL CHECK (kind IN ('signup_bonus','promo','coupon','admin_award','admin_deduct','game_stake','game_win','stake_refund')),
  amount bigint NOT NULL CHECK (amount <> 0),
  balance_after bigint NOT NULL CHECK (balance_after >= 0),
  reason text,
  admin_id bigint REFERENCES admins(id),
  ref_type text,
  ref_id bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ledger_sign CHECK (
    (kind IN ('admin_deduct','game_stake') AND amount < 0) OR
    (kind IN ('signup_bonus','promo','coupon','admin_award','game_win','stake_refund') AND amount > 0)),
  CONSTRAINT ledger_admin_reason CHECK (
    kind NOT IN ('admin_award','admin_deduct') OR (admin_id IS NOT NULL AND length(btrim(reason)) >= 3))
);
CREATE INDEX ledger_user_idx ON virtual_points_ledger (user_id, id DESC);
CREATE INDEX ledger_kind_idx ON virtual_points_ledger (kind, created_at);
CREATE INDEX ledger_created_idx ON virtual_points_ledger (created_at);
CREATE TRIGGER ledger_immutable BEFORE UPDATE OR DELETE ON virtual_points_ledger FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE prediction_results (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  prediction_id bigint NOT NULL UNIQUE REFERENCES predictions(id),
  outcome text NOT NULL CHECK (outcome IN ('won','lost','refunded')),
  result_number int,
  points_awarded int NOT NULL DEFAULT 0 CHECK (points_awarded >= 0),
  ledger_id bigint REFERENCES virtual_points_ledger(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX results_outcome_idx ON prediction_results (outcome);
CREATE TRIGGER results_immutable BEFORE UPDATE OR DELETE ON prediction_results FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- ───────── Coupons ─────────
CREATE TABLE coupons (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code text NOT NULL CHECK (code ~ '^[A-Z0-9_-]{4,32}$'),
  description text,
  points int NOT NULL CHECK (points > 0 AND points <= 100000),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused')),
  expires_at timestamptz,
  max_redemptions int CHECK (max_redemptions IS NULL OR max_redemptions > 0),
  per_user_limit int NOT NULL DEFAULT 1 CHECK (per_user_limit > 0),
  redeemed_count int NOT NULL DEFAULT 0,
  created_by bigint REFERENCES admins(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE UNIQUE INDEX coupons_code_uq ON coupons (code) WHERE deleted_at IS NULL;
CREATE TRIGGER coupons_upd BEFORE UPDATE ON coupons FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TABLE coupon_redemptions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  coupon_id bigint NOT NULL REFERENCES coupons(id),
  user_id bigint NOT NULL REFERENCES users(id),
  points int NOT NULL,
  ledger_id bigint REFERENCES virtual_points_ledger(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX redemptions_coupon_idx ON coupon_redemptions (coupon_id, user_id);
CREATE INDEX redemptions_user_idx ON coupon_redemptions (user_id);

-- ───────── Notifications, support, settings ─────────
CREATE TABLE notifications (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint REFERENCES users(id) ON DELETE CASCADE,   -- NULL = broadcast to everyone
  type text NOT NULL CHECK (type IN ('announcement','points','result','system','account','support')),
  title text NOT NULL,
  body text NOT NULL,
  created_by bigint REFERENCES admins(id),
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX notifications_user_idx ON notifications (user_id, id DESC);
CREATE INDEX notifications_broadcast_idx ON notifications (id DESC) WHERE user_id IS NULL;
CREATE TABLE notification_reads (
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  notification_id bigint NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  read_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, notification_id)
);

CREATE TABLE support_tickets (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users(id),
  subject text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','pending','resolved','closed')),
  priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
  assigned_admin_id bigint REFERENCES admins(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tickets_user_idx ON support_tickets (user_id, id DESC);
CREATE INDEX tickets_status_idx ON support_tickets (status, updated_at DESC);
CREATE TRIGGER tickets_upd BEFORE UPDATE ON support_tickets FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TABLE ticket_messages (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ticket_id bigint NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
  author_type text NOT NULL CHECK (author_type IN ('user','admin')),
  user_id bigint REFERENCES users(id),
  admin_id bigint REFERENCES admins(id),
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ticket_messages_idx ON ticket_messages (ticket_id, id);

CREATE TABLE app_settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_by bigint REFERENCES admins(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ───────── Seed: roles, permissions, default settings (configuration, not demo data) ─────────
INSERT INTO admin_roles (name, label, description, is_system) VALUES
 ('super_admin','Super Admin','Full access, including admin and role management',true),
 ('admin','Admin','Operates the platform; cannot manage admins or roles',true),
 ('manager','Manager','Manages games, predictions, coupons and notifications',true),
 ('support_agent','Support Agent','Handles tickets and views users',true),
 ('analyst','Analyst','Read-only analytics and reports',true);

WITH p(role, perm) AS (VALUES
 ('super_admin','*'),
 ('admin','users.read'),('admin','users.write'),('admin','users.status'),('admin','users.delete'),
 ('admin','points.read'),('admin','points.adjust'),('admin','games.read'),('admin','games.write'),
 ('admin','predictions.read'),('admin','predictions.manage'),('admin','coupons.read'),('admin','coupons.write'),
 ('admin','reports.read'),('admin','analytics.read'),('admin','notifications.write'),
 ('admin','tickets.read'),('admin','tickets.write'),('admin','logs.read'),('admin','admins.read'),('admin','settings.read'),
 ('manager','users.read'),('manager','points.read'),('manager','games.read'),('manager','games.write'),
 ('manager','predictions.read'),('manager','predictions.manage'),('manager','coupons.read'),('manager','coupons.write'),
 ('manager','reports.read'),('manager','analytics.read'),('manager','notifications.write'),
 ('support_agent','users.read'),('support_agent','points.read'),('support_agent','tickets.read'),('support_agent','tickets.write'),
 ('analyst','analytics.read'),('analyst','reports.read'),('analyst','users.read'),('analyst','points.read'),
 ('analyst','predictions.read'),('analyst','games.read'),('analyst','coupons.read'))
INSERT INTO admin_permissions (role_id, permission) SELECT r.id, p.perm FROM p JOIN admin_roles r ON r.name = p.role;

INSERT INTO app_settings (key, value) VALUES
 ('app_name','"Points Platform"'),
 ('signup_bonus_points','100'),
 ('maintenance_mode','false'),
 ('max_login_attempts','5'),
 ('lockout_minutes','15'),
 ('otp_ttl_minutes','10'),
 ('min_password_length','8');
