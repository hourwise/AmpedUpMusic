-- A provider key can expire even when the local intent remains pending.
-- Null on earlier attempted rows signals an unknown retry horizon.
ALTER TABLE email_deliveries ADD COLUMN first_attempt_at TEXT CHECK (
  first_attempt_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', first_attempt_at) IS first_attempt_at
);
