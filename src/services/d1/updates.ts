import { parseHttpsUrl } from '@/lib/https-url.ts';
import { NotFoundError, ValidationError } from '@/lib/validation.ts';
import { slugify } from '@/lib/text.ts';

export const UPDATE_LABELS = {
  blog: 'Blog',
  recap: 'Gig recap',
  social: 'Social post',
} as const;

export type UpdateKind = keyof typeof UPDATE_LABELS;
export type UpdateIntent = 'draft' | 'publish' | 'save';

interface UpdateInput {
  kind: UpdateKind;
  title: string;
  body: string;
  eventId?: string;
  linkUrl?: string;
  imageUrl?: string;
  imageAlt?: string;
}

export interface SiteUpdate extends UpdateInput {
  id: string;
  slug: string;
  publishedAt: string | null;
}

interface UpdateRow {
  id: string;
  slug: string;
  kind: UpdateKind;
  title: string;
  body: string;
  event_id: string | null;
  link_url: string | null;
  image_url: string | null;
  image_alt: string | null;
  published_at: string | null;
}

const selectColumns = 'id, slug, kind, title, body, event_id, link_url, image_url, image_alt, published_at';

function readField(form: FormData, key: string): string {
  const value = form.get(key);
  return typeof value === 'string' ? value.trim() : '';
}

export function parseUpdateForm(form: FormData): UpdateInput {
  const fields: Record<string, string> = {};
  const kind = readField(form, 'kind') as UpdateKind;
  const title = readField(form, 'title');
  const body = readField(form, 'body');
  const eventId = readField(form, 'eventId') || undefined;
  const link = readField(form, 'linkUrl');
  const linkUrl = link ? parseHttpsUrl(link) : undefined;
  const image = readField(form, 'imageUrl');
  const imageUrl = /^\/media\/[a-zA-Z0-9_-]+$/.test(image) ? image : parseHttpsUrl(image);
  const imageAlt = readField(form, 'imageAlt');

  if (!Object.hasOwn(UPDATE_LABELS, kind)) fields.kind = 'Choose a post type.';
  if (!title || title.length > 160) fields.title = 'Enter a title of up to 160 characters.';
  if ((!body && kind !== 'social') || body.length > 12000) fields.body = 'Enter post text of up to 12,000 characters.';
  if (eventId && !/^[A-Za-z0-9_-]{1,128}$/.test(eventId)) fields.eventId = 'Choose a gig from the list.';
  if ((link || kind === 'social') && !linkUrl) fields.linkUrl = 'Enter a full HTTPS link to the post or related page.';
  if (image && !imageUrl) fields.imageUrl = 'Use an HTTPS image URL or an Amped Up media path.';
  if (imageUrl && (!imageAlt || imageAlt.length > 200)) fields.imageAlt = 'Describe the image in up to 200 characters.';
  if (Object.keys(fields).length) throw new ValidationError(fields);

  return { kind, title, body, eventId, linkUrl, imageUrl, imageAlt: imageUrl ? imageAlt : undefined };
}

function toUpdate(row: UpdateRow): SiteUpdate {
  return {
    id: row.id,
    slug: row.slug,
    kind: row.kind,
    title: row.title,
    body: row.body,
    eventId: row.event_id ?? undefined,
    linkUrl: row.link_url ? parseHttpsUrl(row.link_url) : undefined,
    imageUrl: row.image_url ?? undefined,
    imageAlt: row.image_alt ?? undefined,
    publishedAt: row.published_at,
  };
}

export function createD1Updates(db: D1Database, now = () => new Date()) {
  const listPublished = async (eventId?: string): Promise<SiteUpdate[]> => {
    const base = `select ${selectColumns} from site_updates where published_at is not null`;
    const order = ' order by published_at desc, id';
    const query = eventId
      ? db.prepare(base + ' and event_id = ?1' + order).bind(eventId)
      : db.prepare(base + order);
    return (await query.all<UpdateRow>()).results.map(toUpdate);
  };

  const listAdmin = async (): Promise<SiteUpdate[]> =>
    (await db.prepare(`select ${selectColumns} from site_updates order by updated_at desc, id`)
      .all<UpdateRow>()).results.map(toUpdate);

  const getPublished = async (slug: string): Promise<SiteUpdate | null> => {
    const row = await db.prepare(
      `select ${selectColumns} from site_updates where slug = ?1 and published_at is not null`,
    ).bind(slug).first<UpdateRow>();
    return row ? toUpdate(row) : null;
  };

  const listPublishedSlugs = async (): Promise<string[]> =>
    (await db.prepare('select slug from site_updates where published_at is not null order by published_at desc, id')
      .all<{ slug: string }>()).results.map((row) => row.slug);

  const audit = (id: string, email: string, action: string, at: string) =>
    db.prepare(`
      insert into audit_log (id, actor_email, action, entity_type, entity_id, summary, occurred_at)
      values (?1, ?2, ?3, 'site_update', ?4, 'Updated site publication', ?5)
    `).bind(`aud_${crypto.randomUUID()}`, email, action, id, at);

  async function save(id: string | undefined, input: UpdateInput, intent: UpdateIntent, email: string): Promise<string> {
    if (input.eventId && !await db.prepare('select id from events where id = ?1').bind(input.eventId).first()) {
      throw new ValidationError({ eventId: 'Choose an existing gig.' });
    }
    const at = now().toISOString();
    const fields = [input.kind, input.title, input.body, input.eventId ?? null, input.linkUrl ?? null,
      input.imageUrl ?? null, input.imageAlt ?? null];
    if (id) {
      const current = await db.prepare('select id from site_updates where id = ?1').bind(id).first();
      if (!current) throw new NotFoundError('That post no longer exists.');
      await db.batch([
        db.prepare(`
          update site_updates set kind = ?1, title = ?2, body = ?3, event_id = ?4, link_url = ?5,
            image_url = ?6, image_alt = ?7, updated_at = ?8,
            published_at = case when ?9 = 'publish' then coalesce(published_at, ?8) else published_at end
          where id = ?10
        `).bind(...fields, at, intent, id),
        audit(id, email, intent === 'publish' ? 'update.published' : 'update.edited', at),
      ]);
      return id;
    }

    const uuid = crypto.randomUUID();
    const newId = `upd_${uuid}`;
    const slug = `${slugify(input.title) || 'update'}-${uuid.slice(0, 12)}`;
    await db.batch([
      db.prepare(`
        insert into site_updates (kind, title, body, event_id, link_url, image_url, image_alt,
          updated_at, published_at, id, slug)
        values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
      `).bind(...fields, at, intent === 'publish' ? at : null, newId, slug),
      audit(newId, email, intent === 'publish' ? 'update.published' : 'update.created', at),
    ]);
    return newId;
  }

  async function unpublish(id: string, email: string): Promise<void> {
    const at = now().toISOString();
    await db.batch([
      db.prepare(`
        insert into audit_log (id, actor_email, action, entity_type, entity_id, summary, occurred_at)
        select ?1, ?2, 'update.unpublished', 'site_update', id, 'Updated site publication', ?3
        from site_updates where id = ?4 and published_at is not null
      `).bind(`aud_${crypto.randomUUID()}`, email, at, id),
      db.prepare('update site_updates set published_at = null, updated_at = ?2 where id = ?1 and published_at is not null')
        .bind(id, at),
    ]);
  }

  return { listPublished, getPublished, listPublishedSlugs, listAdmin, save, unpublish };
}
