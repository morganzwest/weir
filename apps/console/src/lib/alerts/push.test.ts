import { describe, expect, it } from 'vitest';
import { base64UrlBytes, deviceLabelFor, subscriptionInput } from './push';

describe('browser alerts helpers (D-282)', () => {
  it('names the device from its user agent', () => {
    expect(
      deviceLabelFor(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
      ),
    ).toBe('Chrome on Windows');
    expect(
      deviceLabelFor(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0',
      ),
    ).toBe('Edge on Windows');
    expect(
      deviceLabelFor(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.6; rv:133.0) Gecko/20100101 Firefox/133.0',
      ),
    ).toBe('Firefox on macOS');
    expect(
      deviceLabelFor(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('Safari on iPhone');
    expect(deviceLabelFor('')).toBe('This browser');
  });

  it('decodes base64url keys', () => {
    expect([...base64UrlBytes('AQID_-8')]).toEqual([1, 2, 3, 255, 239]);
  });

  it('sends the endpoint and keys only', () => {
    expect(
      subscriptionInput(
        {
          endpoint: 'https://fcm.googleapis.com/x',
          keys: { p256dh: 'p', auth: 'a', extra: 'x' },
        },
        'Laptop',
      ),
    ).toEqual({
      endpoint: 'https://fcm.googleapis.com/x',
      keys: { p256dh: 'p', auth: 'a' },
      deviceLabel: 'Laptop',
    });
  });
});
