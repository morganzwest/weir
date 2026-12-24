import { describe, expect, it, vi } from 'vitest';

vi.mock('./ui-gallery', () => ({ UiGallery: () => null }));

const { default: UiPage } = await import('./page');
const searchParams = Promise.resolve({});

describe('/_ui', () => {
  it('is not found in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    await expect(UiPage({ searchParams })).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404/);
  });

  it('renders the gallery in development', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const element = await UiPage({ searchParams: Promise.resolve({ theme: 'dark' }) });
    expect(element.props).toEqual({ initialTheme: 'dark' });
  });
});
