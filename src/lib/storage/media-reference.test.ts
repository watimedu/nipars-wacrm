import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserMediaUrl, isMediaPath, storageMediaReference } from './media-reference';

afterEach(() => vi.unstubAllEnvs());

describe('private media references', () => {
  it('resolves legacy URLs only for the configured Supabase project', () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://crm-storage.example');
    const path = 'account-abc/inbound/test document.pdf';
    const url = `https://crm-storage.example/storage/v1/object/public/chat-media/${encodeURI(path)}`;
    expect(storageMediaReference(url)).toEqual({ bucket: 'chat-media', path });
    expect(browserMediaUrl(url)).toBe(`/api/storage-media?${new URLSearchParams({ bucket: 'chat-media', path })}`);
    expect(browserMediaUrl(url.replace('crm-storage.example', 'external.example'))).toBe(url.replace('crm-storage.example', 'external.example'));
  });

  it('rejects ambiguous object paths', () => {
    expect(isMediaPath('account-abc/../file.jpg')).toBe(false);
    expect(isMediaPath('account-abc//file.jpg')).toBe(false);
    expect(isMediaPath('account-abc/folder\\file.jpg')).toBe(false);
  });
});
