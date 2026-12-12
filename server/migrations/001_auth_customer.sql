CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY,
  email VARCHAR(254) NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'customer' CHECK (role IN ('customer', 'admin')),
  phone VARCHAR(32),
  email_verified_at TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_uq ON users (lower(email));
CREATE UNIQUE INDEX IF NOT EXISTS users_single_admin_uq ON users (role) WHERE role = 'admin';

CREATE TABLE IF NOT EXISTS auth_sessions (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_activity_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS auth_sessions_user_expiry_idx ON auth_sessions (user_id, expires_at);
CREATE INDEX IF NOT EXISTS auth_sessions_active_idx ON auth_sessions (id) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS email_otp_challenges (
  id UUID PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  email VARCHAR(254) NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('signup', 'customer_recovery', 'admin_login')),
  otp_hash CHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  attempt_count SMALLINT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0)
);

CREATE INDEX IF NOT EXISTS email_otp_lookup_idx
  ON email_otp_challenges (lower(email), purpose, created_at DESC);
CREATE INDEX IF NOT EXISTS email_otp_active_idx
  ON email_otp_challenges (expires_at) WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS password_recovery_grants (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash CHAR(64) NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS password_recovery_active_idx
  ON password_recovery_grants (user_id, expires_at) WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS delivery_service_areas (
  state_code CHAR(2) PRIMARY KEY,
  state_name VARCHAR(80) NOT NULL,
  is_enabled BOOLEAN NOT NULL DEFAULT TRUE
);

INSERT INTO delivery_service_areas (state_code, state_name) VALUES
  ('AP', 'Andhra Pradesh'),
  ('TS', 'Telangana'),
  ('TN', 'Tamil Nadu'),
  ('KA', 'Karnataka'),
  ('KL', 'Kerala')
ON CONFLICT (state_code) DO UPDATE SET state_name = EXCLUDED.state_name;

CREATE TABLE IF NOT EXISTS customer_addresses (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  recipient_name VARCHAR(160) NOT NULL,
  phone VARCHAR(32) NOT NULL,
  address_line1 VARCHAR(240) NOT NULL,
  address_line2 VARCHAR(240),
  city VARCHAR(120) NOT NULL,
  state_code CHAR(2) NOT NULL REFERENCES delivery_service_areas(state_code),
  postal_code CHAR(6) NOT NULL CHECK (postal_code ~ '^[0-9]{6}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS customer_addresses_state_pin_idx
  ON customer_addresses (state_code, postal_code);

CREATE TABLE IF NOT EXISTS schema_migrations (
  name TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
