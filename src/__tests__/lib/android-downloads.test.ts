import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bytesToBase64,
  installAndroidDownloadInterceptor,
  isNativeAndroid,
  sanitizeFileName,
  uniqueFileName,
} from '@/lib/native/android-downloads';

describe('android download helpers', () => {
  afterEach(() => {
    delete (window as unknown as { Capacitor?: unknown }).Capacitor;
  });

  it('removes characters Android file systems reject', () => {
    expect(sanitizeFileName('a/b\\c:d*e?.pdf')).toBe('a_b_c_d_e_.pdf');
    expect(sanitizeFileName('..hidden.pdf')).toBe('hidden.pdf');
    expect(sanitizeFileName('')).toBe('download.bin');
  });

  it('adds a numeric suffix before the extension when the name is taken', () => {
    const taken = new Set(['report.pdf', 'report (2).pdf']);
    expect(uniqueFileName('new.pdf', (n) => taken.has(n))).toBe('new.pdf');
    expect(uniqueFileName('report.pdf', (n) => taken.has(n))).toBe('report (3).pdf');
    expect(uniqueFileName('README', (n) => n === 'README')).toBe('README (2)');
  });

  it('encodes bytes as base64 in chunks that concatenate cleanly', () => {
    const bytes = new Uint8Array(100000).map((_, i) => i % 251);
    const whole = bytesToBase64(bytes);
    expect(Buffer.from(whole, 'base64').equals(Buffer.from(bytes))).toBe(true);
    const split = 3 * 1000;
    const joined = bytesToBase64(bytes.subarray(0, split)) + bytesToBase64(bytes.subarray(split));
    expect(joined).toBe(whole);
  });

  it('is inactive outside the Android app', () => {
    expect(isNativeAndroid()).toBe(false);
    const original = HTMLAnchorElement.prototype.click;
    const uninstall = installAndroidDownloadInterceptor(vi.fn());
    expect(HTMLAnchorElement.prototype.click).toBe(original);
    uninstall();
  });

  it('intercepts download links inside the Android app and restores on uninstall', () => {
    (window as unknown as { Capacitor: unknown }).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
    };
    expect(isNativeAndroid()).toBe(true);
    const original = HTMLAnchorElement.prototype.click;
    const uninstall = installAndroidDownloadInterceptor(vi.fn());
    expect(HTMLAnchorElement.prototype.click).not.toBe(original);

    const plain = document.createElement('a');
    plain.href = 'https://example.com/page';
    document.body.appendChild(plain);
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    plain.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);

    const download = document.createElement('a');
    download.href = 'blob:https://localhost/1234';
    download.setAttribute('download', 'out.pdf');
    document.body.appendChild(download);
    const dlEvent = new MouseEvent('click', { bubbles: true, cancelable: true });
    download.dispatchEvent(dlEvent);
    expect(dlEvent.defaultPrevented).toBe(true);

    uninstall();
    expect(HTMLAnchorElement.prototype.click).toBe(original);
    plain.remove();
    download.remove();
  });
});
