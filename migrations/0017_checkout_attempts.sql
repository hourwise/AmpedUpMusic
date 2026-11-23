-- A browser grants access to its attempt with a high-entropy token. Only its
-- digest is stored. Null columns leave pre-existing orders untouched.
ALTER TABLE orders ADD COLUMN checkout_attempt_hash TEXT;
ALTER TABLE orders ADD COLUMN checkout_request_hash TEXT;
ALTER TABLE orders ADD COLUMN hosted_checkout_url TEXT;
ALTER TABLE orders ADD COLUMN payment_attempt_declined INTEGER NOT NULL DEFAULT 0 CHECK (payment_attempt_declined IN (0, 1));

CREATE UNIQUE INDEX orders_checkout_attempt_unique
  ON orders (checkout_attempt_hash) WHERE checkout_attempt_hash IS NOT NULL;
