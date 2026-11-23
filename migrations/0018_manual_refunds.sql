-- Local evidence for refunds already confirmed outside the application.
CREATE TABLE manual_refunds (
  evidence_reference TEXT PRIMARY KEY NOT NULL,
  order_id TEXT NOT NULL REFERENCES orders (id) ON DELETE RESTRICT,
  amount_in_pence INTEGER NOT NULL CHECK (amount_in_pence > 0),
  operator_email TEXT NOT NULL,
  recorded_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', recorded_at) IS recorded_at)
) STRICT;

CREATE INDEX manual_refunds_order_idx ON manual_refunds (order_id);
