-- MyMangoOrchard complete PostgreSQL schema.
-- Apply to an empty database as its owner: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f server/schema.sql
-- Safe to re-run on this schema; seed rows are inserted idempotently.

BEGIN;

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
CREATE INDEX IF NOT EXISTS email_otp_lookup_idx ON email_otp_challenges (lower(email), purpose, created_at DESC);
CREATE INDEX IF NOT EXISTS email_otp_active_idx ON email_otp_challenges (expires_at) WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS password_recovery_grants (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash CHAR(64) NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS password_recovery_active_idx ON password_recovery_grants (user_id, expires_at) WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS delivery_service_areas (
  id UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  state_code CHAR(2) PRIMARY KEY,
  state_name VARCHAR(80) NOT NULL,
  is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  shipping_fee_paise INTEGER NOT NULL DEFAULT 10000 CHECK (shipping_fee_paise >= 0),
  free_shipping_threshold_paise INTEGER NOT NULL DEFAULT 100000 CHECK (free_shipping_threshold_paise >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE delivery_service_areas ADD COLUMN IF NOT EXISTS id UUID DEFAULT gen_random_uuid();
ALTER TABLE delivery_service_areas ADD COLUMN IF NOT EXISTS shipping_fee_paise INTEGER NOT NULL DEFAULT 10000;
ALTER TABLE delivery_service_areas ADD COLUMN IF NOT EXISTS free_shipping_threshold_paise INTEGER NOT NULL DEFAULT 100000;
ALTER TABLE delivery_service_areas ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE delivery_service_areas ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
INSERT INTO delivery_service_areas (state_code, state_name) VALUES
  ('AP', 'Andhra Pradesh'), ('TS', 'Telangana'), ('TN', 'Tamil Nadu'), ('KA', 'Karnataka'), ('KL', 'Kerala')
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
CREATE INDEX IF NOT EXISTS customer_addresses_state_pin_idx ON customer_addresses (state_code, postal_code);

CREATE TABLE IF NOT EXISTS products (
  id UUID PRIMARY KEY,
  slug VARCHAR(180) NOT NULL UNIQUE,
  name VARCHAR(160) NOT NULL,
  description TEXT,
  origin VARCHAR(160),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS products_active_name_idx ON products (is_active, name);

CREATE TABLE IF NOT EXISTS product_variants (
  id UUID PRIMARY KEY,
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  sku VARCHAR(80) NOT NULL UNIQUE,
  grade VARCHAR(80) NOT NULL,
  package_weight_grams INTEGER NOT NULL CHECK (package_weight_grams > 0),
  package_label VARCHAR(100),
  price_paise BIGINT NOT NULL CHECK (price_paise > 0),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (product_id, grade, package_weight_grams)
);
CREATE INDEX IF NOT EXISTS product_variants_product_active_idx ON product_variants (product_id, is_active);
CREATE INDEX IF NOT EXISTS product_variants_active_price_idx ON product_variants (is_active, price_paise);

CREATE TABLE IF NOT EXISTS product_images (
  id UUID PRIMARY KEY,
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  imagekit_file_id VARCHAR(200) NOT NULL UNIQUE,
  url TEXT NOT NULL CHECK (url ~ '^https://'),
  alt_text VARCHAR(240),
  sort_order SMALLINT NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS product_images_product_order_idx ON product_images (product_id, sort_order);

CREATE TABLE IF NOT EXISTS inventory_batches (
  id UUID PRIMARY KEY,
  variant_id UUID NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  batch_number VARCHAR(100) NOT NULL,
  received_quantity INTEGER NOT NULL CHECK (received_quantity > 0),
  remaining_quantity INTEGER NOT NULL DEFAULT 0 CHECK (remaining_quantity >= 0),
  reserved_quantity INTEGER NOT NULL DEFAULT 0 CHECK (reserved_quantity >= 0 AND reserved_quantity <= remaining_quantity),
  stocked_in_at DATE NOT NULL DEFAULT CURRENT_DATE,
  expires_at DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'near_expiry', 'expired', 'depleted', 'removed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (expires_at >= stocked_in_at),
  UNIQUE (variant_id, batch_number)
);
CREATE INDEX IF NOT EXISTS inventory_batches_fefo_idx ON inventory_batches (variant_id, expires_at, stocked_in_at, id);
CREATE INDEX IF NOT EXISTS inventory_batches_available_idx ON inventory_batches (variant_id, expires_at) WHERE status = 'active' AND remaining_quantity > reserved_quantity;
CREATE INDEX IF NOT EXISTS inventory_batches_expiry_idx ON inventory_batches (status, expires_at);

CREATE TABLE IF NOT EXISTS inventory_transactions (
  id UUID PRIMARY KEY,
  batch_id UUID NOT NULL REFERENCES inventory_batches(id) ON DELETE RESTRICT,
  transaction_type TEXT NOT NULL CHECK (transaction_type IN ('receipt', 'adjustment_in', 'adjustment_out', 'reserve', 'release', 'sale', 'expiry', 'return')),
  quantity_delta INTEGER NOT NULL CHECK (quantity_delta <> 0),
  on_hand_delta INTEGER NOT NULL DEFAULT 0,
  reserved_delta INTEGER NOT NULL DEFAULT 0,
  reference_type VARCHAR(40),
  reference_id UUID,
  reason TEXT,
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS inventory_transactions_batch_idx ON inventory_transactions (batch_id, created_at DESC);
CREATE INDEX IF NOT EXISTS inventory_transactions_reference_idx ON inventory_transactions (reference_type, reference_id);
CREATE INDEX IF NOT EXISTS inventory_transactions_type_idx ON inventory_transactions (transaction_type, created_at DESC);

CREATE TABLE IF NOT EXISTS carts (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS cart_items (
  id UUID PRIMARY KEY,
  cart_id UUID NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
  variant_id UUID NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (cart_id, variant_id)
);
CREATE INDEX IF NOT EXISTS cart_items_variant_idx ON cart_items (variant_id);

CREATE TABLE IF NOT EXISTS orders (
  id UUID PRIMARY KEY,
  order_number VARCHAR(40) NOT NULL UNIQUE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'pending_payment' CHECK (status IN ('pending_payment', 'placed', 'packed', 'dispatched', 'delivered', 'cancelled', 'refund_initiated', 'refund_processed', 'payment_exception')),
  payment_status TEXT NOT NULL DEFAULT 'pending' CHECK (payment_status IN ('pending', 'paid', 'failed', 'partially_refunded', 'refunded', 'refund_pending', 'exception')),
  currency CHAR(3) NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  subtotal_paise BIGINT NOT NULL CHECK (subtotal_paise >= 0),
  shipping_paise BIGINT NOT NULL CHECK (shipping_paise >= 0),
  total_paise BIGINT NOT NULL CHECK (total_paise = subtotal_paise + shipping_paise),
  recipient_name VARCHAR(160) NOT NULL,
  delivery_phone VARCHAR(32) NOT NULL,
  address_line1 VARCHAR(240) NOT NULL,
  address_line2 VARCHAR(240),
  city VARCHAR(120) NOT NULL,
  state_code CHAR(2) NOT NULL REFERENCES delivery_service_areas(state_code),
  postal_code CHAR(6) NOT NULL CHECK (postal_code ~ '^[0-9]{6}$'),
  parcel_order_id VARCHAR(160),
  tracking_url TEXT,
  placed_at TIMESTAMPTZ,
  dispatched_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  refund_amount_paise BIGINT NOT NULL DEFAULT 0 CHECK (refund_amount_paise >= 0),
  refund_status TEXT CHECK (refund_status IN ('initiated', 'processed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_user_created_idx ON orders (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_status_created_idx ON orders (status, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_payment_status_created_idx ON orders (payment_status, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_pending_timeout_idx ON orders (created_at) WHERE status = 'pending_payment';

CREATE TABLE IF NOT EXISTS order_items (
  id UUID PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  product_id UUID REFERENCES products(id) ON DELETE SET NULL,
  variant_id UUID REFERENCES product_variants(id) ON DELETE SET NULL,
  product_name VARCHAR(160) NOT NULL,
  sku VARCHAR(80) NOT NULL,
  grade VARCHAR(80) NOT NULL,
  package_weight_grams INTEGER NOT NULL CHECK (package_weight_grams > 0),
  unit_price_paise BIGINT NOT NULL CHECK (unit_price_paise >= 0),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  line_total_paise BIGINT NOT NULL CHECK (line_total_paise = unit_price_paise * quantity),
  image_url_snapshot TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_items_order_idx ON order_items (order_id, id);
CREATE INDEX IF NOT EXISTS order_items_variant_idx ON order_items (variant_id);

CREATE TABLE IF NOT EXISTS inventory_reservations (
  id UUID PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'consumed', 'released', 'expired', 'exception')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  released_at TIMESTAMPTZ,
  consumed_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS inventory_reservations_active_order_uq ON inventory_reservations (order_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS inventory_reservations_expiry_idx ON inventory_reservations (status, expires_at);
CREATE TABLE IF NOT EXISTS reservation_allocations (
  id UUID PRIMARY KEY,
  reservation_id UUID NOT NULL REFERENCES inventory_reservations(id) ON DELETE RESTRICT,
  batch_id UUID NOT NULL REFERENCES inventory_batches(id) ON DELETE RESTRICT,
  order_item_id UUID NOT NULL REFERENCES order_items(id) ON DELETE RESTRICT,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  UNIQUE (reservation_id, batch_id, order_item_id)
);
CREATE INDEX IF NOT EXISTS reservation_allocations_batch_idx ON reservation_allocations (batch_id);

CREATE TABLE IF NOT EXISTS payments (
  id UUID PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  attempt_number SMALLINT NOT NULL CHECK (attempt_number > 0),
  provider TEXT NOT NULL DEFAULT 'razorpay' CHECK (provider = 'razorpay'),
  razorpay_order_id VARCHAR(100) UNIQUE,
  razorpay_payment_id VARCHAR(100) UNIQUE,
  amount_paise BIGINT NOT NULL CHECK (amount_paise > 0),
  currency CHAR(3) NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  method TEXT CHECK (method IS NULL OR method = 'upi'),
  status TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'pending', 'authorized', 'captured', 'failed', 'abandoned', 'late_success', 'exception')),
  signature_verified BOOLEAN NOT NULL DEFAULT FALSE,
  signature_verified_at TIMESTAMPTZ,
  provider_error_code TEXT,
  provider_error_description TEXT,
  paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (order_id, attempt_number)
);
CREATE INDEX IF NOT EXISTS payments_order_created_idx ON payments (order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS payments_status_created_idx ON payments (status, created_at);
CREATE TABLE IF NOT EXISTS payment_webhook_events (
  id UUID PRIMARY KEY,
  provider_event_id VARCHAR(160) NOT NULL UNIQUE,
  event_type VARCHAR(120) NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  signature_valid BOOLEAN NOT NULL,
  payment_id UUID REFERENCES payments(id) ON DELETE SET NULL,
  order_id UUID REFERENCES orders(id) ON DELETE SET NULL,
  processing_status TEXT NOT NULL DEFAULT 'received' CHECK (processing_status IN ('received', 'processed', 'ignored', 'failed')),
  processed_at TIMESTAMPTZ,
  safe_error_summary TEXT,
  payload_hash CHAR(64)
);
CREATE INDEX IF NOT EXISTS payment_webhook_processing_idx ON payment_webhook_events (processing_status, received_at);

CREATE TABLE IF NOT EXISTS admin_alerts (
  id UUID PRIMARY KEY,
  alert_type TEXT NOT NULL CHECK (alert_type IN ('low_stock', 'near_expiry', 'expired_stock', 'integration_error', 'payment_exception')),
  product_id UUID REFERENCES products(id) ON DELETE SET NULL,
  variant_id UUID REFERENCES product_variants(id) ON DELETE SET NULL,
  batch_id UUID REFERENCES inventory_batches(id) ON DELETE SET NULL,
  title VARCHAR(180) NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  dismissed_at TIMESTAMPTZ,
  dismissed_by UUID REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS admin_alerts_active_idx ON admin_alerts (created_at DESC) WHERE dismissed_at IS NULL;
CREATE INDEX IF NOT EXISTS admin_alerts_type_idx ON admin_alerts (alert_type, created_at DESC);

CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id UUID PRIMARY KEY,
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  action VARCHAR(100) NOT NULL,
  entity_type VARCHAR(80) NOT NULL,
  entity_id UUID,
  before_data JSONB,
  after_data JSONB,
  request_id VARCHAR(100),
  ip_address INET,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS admin_audit_entity_idx ON admin_audit_logs (entity_type, entity_id, created_at DESC);
CREATE INDEX IF NOT EXISTS admin_audit_actor_idx ON admin_audit_logs (actor_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS admin_audit_action_idx ON admin_audit_logs (action, created_at DESC);

CREATE TABLE IF NOT EXISTS seller_settings (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  business_name VARCHAR(160) NOT NULL,
  contact_email VARCHAR(254) NOT NULL,
  contact_phone VARCHAR(32) NOT NULL,
  address_line1 VARCHAR(240) NOT NULL,
  city VARCHAR(120) NOT NULL,
  district VARCHAR(120) NOT NULL,
  postal_code CHAR(6) NOT NULL CHECK (postal_code ~ '^[0-9]{6}$'),
  state_code CHAR(2) NOT NULL REFERENCES delivery_service_areas(state_code),
  updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO seller_settings (id, business_name, contact_email, contact_phone, address_line1, city, district, postal_code, state_code)
VALUES (1, 'MyMangoOrchard', 'mymangoorchard@gmail.com', '9999999999', 'Anumpalli', 'Rayachoty', 'YSR District', '516269', 'AP')
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS integration_settings (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  razorpay_key_id TEXT,
  razorpay_key_secret TEXT,
  razorpay_webhook_secret TEXT,
  google_oauth_client_id TEXT,
  google_oauth_client_secret TEXT,
  google_oauth_refresh_token TEXT,
  google_sender_email VARCHAR(254) NOT NULL DEFAULT 'mymangoorchard@gmail.com',
  google_connected_at TIMESTAMPTZ,
  updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS google_oauth_states (
  state_hash CHAR(64) PRIMARY KEY,
  admin_session_id UUID NOT NULL REFERENCES auth_sessions(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS google_oauth_states_expiry_idx ON google_oauth_states (expires_at) WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS schema_migrations (
  name TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMIT;
