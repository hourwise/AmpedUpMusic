-- Existing gigs retain Amped Up checkout. Ticketing mode is independent of
-- publication and applies only to new purchases.
ALTER TABLE events ADD COLUMN ticketing_mode TEXT NOT NULL DEFAULT 'internal'
  CHECK (ticketing_mode IN ('internal', 'external', 'disabled'));

ALTER TABLE events ADD COLUMN external_ticket_url TEXT CHECK (
  (ticketing_mode = 'external' AND external_ticket_url IS NOT NULL AND external_ticket_url LIKE 'https://%')
  OR (ticketing_mode <> 'external' AND external_ticket_url IS NULL)
);
