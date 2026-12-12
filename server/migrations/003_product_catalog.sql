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
