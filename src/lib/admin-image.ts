import { MAX_UPLOAD_BYTES, type MediaRole } from './upload.ts';

export function checkAdminImage(file: File, alt: string): void {
  if (!alt.trim()) throw new Error('Add an image description before uploading.');
  if (file.size === 0) throw new Error('Choose an image that contains data.');
  if (file.size > MAX_UPLOAD_BYTES) throw new Error('Choose an image of 8 MB or less.');
}

export async function uploadAdminImage(input: {
  file: File;
  alt: string;
  role: MediaRole;
  eventId?: string;
}): Promise<string> {
  checkAdminImage(input.file, input.alt);
  const data = new FormData();
  data.append('file', input.file);
  data.append('role', input.role);
  data.append('alt', input.alt.trim());
  if (input.eventId) data.append('eventId', input.eventId);

  const response = await fetch('/api/admin/media', { method: 'POST', body: data });
  const result = (await response.json().catch(() => ({}))) as {
    ok?: boolean;
    url?: string;
    fields?: Record<string, string>;
  };
  if (!response.ok || !result.ok || !result.url || !/^\/media\/[A-Za-z0-9_-]+$/.test(result.url)) {
    throw new Error(Object.values(result.fields ?? {}).filter(Boolean).join(' ') ||
      'The image could not be uploaded. Please try again.');
  }
  return result.url;
}
