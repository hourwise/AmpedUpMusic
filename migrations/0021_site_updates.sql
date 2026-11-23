CREATE TABLE site_updates (
  id TEXT PRIMARY KEY NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('blog', 'recap', 'social')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  event_id TEXT REFERENCES events (id) ON DELETE SET NULL,
  link_url TEXT,
  image_url TEXT,
  image_alt TEXT,
  published_at TEXT,
  updated_at TEXT NOT NULL,
  CHECK (kind <> 'social' OR link_url IS NOT NULL),
  CHECK ((image_url IS NULL) = (image_alt IS NULL))
) STRICT;

CREATE INDEX site_updates_published_idx ON site_updates (published_at DESC, id)
  WHERE published_at IS NOT NULL;
CREATE INDEX site_updates_event_idx ON site_updates (event_id, published_at DESC);
