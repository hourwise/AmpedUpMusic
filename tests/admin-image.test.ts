import { afterEach, describe, expect, it, vi } from 'vitest';
import { uploadAdminImage } from '../src/lib/admin-image.ts';

const image = new File(['fixture'], 'flyer.png', { type: 'image/png' });

describe('admin image upload', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends a gig flyer through the existing authenticated media route', async () => {
    const fetchMock = vi.fn(async (_url: string, _request: RequestInit) =>
      Response.json({ ok: true, url: '/media/med_flyer' }, { status: 201 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await expect(uploadAdminImage({ file: image, alt: '  Gig flyer  ', role: 'poster', eventId: 'evt_gig' }))
      .resolves.toBe('/media/med_flyer');
    const [url, request] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/admin/media');
    expect(request.method).toBe('POST');
    const fields = request.body as FormData;
    expect(fields.get('file')).toEqual(image);
    expect(fields.get('role')).toBe('poster');
    expect(fields.get('alt')).toBe('Gig flyer');
    expect(fields.get('eventId')).toBe('evt_gig');
  });

  it('blocks images with no description before any request and reports media validation errors', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ ok: false, fields: { file: 'Only JPEG, PNG, WebP or AVIF images can be uploaded.' } }, { status: 400 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await expect(uploadAdminImage({ file: image, alt: ' ', role: 'og' })).rejects.toThrow(/description/i);
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(uploadAdminImage({ file: image, alt: 'Gig cover', role: 'og' })).rejects.toThrow(/Only JPEG/);
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
