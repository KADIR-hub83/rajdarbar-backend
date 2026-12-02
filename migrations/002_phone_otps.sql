-- Standalone phone OTP (SMS / WhatsApp) — independent of user accounts.
CREATE TABLE phone_otps (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  phone text NOT NULL,                       -- E.164, e.g. +919876543210
  channel text NOT NULL CHECK (channel IN ('sms','whatsapp','auto')),   -- what the caller asked for
  delivered_via text CHECK (delivered_via IN ('sms','whatsapp')),       -- what actually went out
  code_hash text NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  ip text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX phone_otps_lookup_idx ON phone_otps (phone, created_at DESC);
