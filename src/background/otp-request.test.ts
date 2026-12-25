import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleFetchOtp, type FetchOtpMessage, type OtpRequestDependencies } from './otp-request';

const MESSAGE: FetchOtpMessage = {
  action: 'fetchOTP',
  domain: 'example.com',
  websiteDomain: 'login.example.com',
  autoFill: true,
  tabId: 7,
  frameIds: [0, 3],
  requestId: 'req-1'
};

let events: string[];
let store: Record<string, unknown>;
let writeText: ReturnType<typeof vi.fn>;
let sendTabMessage: ReturnType<typeof vi.fn>;

function createDeps(overrides: Partial<OtpRequestDependencies> = {}): OtpRequestDependencies {
  return {
    accounts: {
      getActiveAccountToken: async () => ({ token: 'token', email: 'me@example.com' }),
      getActiveAccountEmail: async () => 'me@example.com',
      hasAccounts: async () => true
    },
    storage: {
      get: async () => ({ ...store }),
      set: async items => { Object.assign(store, items); },
      remove: async key => { delete store[key as string]; }
    },
    sendTabMessage: sendTabMessage as unknown as OtpRequestDependencies['sendTabMessage'],
    ...overrides
  };
}

beforeEach(() => {
  events = [];
  store = {};
  writeText = vi.fn(async () => { events.push('copy'); });
  sendTabMessage = vi.fn(async () => {
    events.push('fill');
    return { success: true, strategy: 'single' };
  });

  vi.stubGlobal('navigator', { clipboard: { writeText } });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(
    url.includes('?q=')
      ? { messages: [{ id: 'm1' }] }
      : { snippet: 'Your verification code is 482913', payload: { headers: [] } }
  ))));
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('handleFetchOtp', () => {
  it('copies before filling, then stores and returns the same result', async () => {
    const response = await handleFetchOtp(MESSAGE, createDeps());

    expect(events).toEqual(['copy', 'fill']);
    expect(writeText).toHaveBeenCalledWith('482913');
    expect(response).toMatchObject({
      success: true,
      requestId: 'req-1',
      result: { success: true, otp: '482913', copied: true, tabId: 7, autoFillResult: { success: true } }
    });
    expect(response.success && response.result).toEqual(store.latest_otp_result);
    expect(store).not.toHaveProperty('otp_request_in_flight');
  });

  it('still fills and reports copied: false when the clipboard refuses', async () => {
    writeText.mockRejectedValue(new Error('denied'));
    const response = await handleFetchOtp(MESSAGE, createDeps());

    expect(response).toMatchObject({ result: { otp: '482913', copied: false, autoFillResult: { success: true } } });
  });

  it('reports copied: false when background workers have no clipboard', async () => {
    vi.stubGlobal('navigator', {});
    const response = await handleFetchOtp(MESSAGE, createDeps());

    expect(response).toMatchObject({ result: { otp: '482913', copied: false } });
  });

  it('keeps the copied code when no frame can be filled', async () => {
    sendTabMessage
      .mockResolvedValueOnce({ success: false, strategy: 'none', reason: 'no-inputs' })
      .mockRejectedValue(new Error('no receiver'));
    const response = await handleFetchOtp(MESSAGE, createDeps());

    expect(sendTabMessage.mock.calls.map(call => call[2])).toEqual([{ frameId: 0 }, { frameId: 3 }, undefined]);
    expect(response).toMatchObject({
      result: { success: true, copied: true, autoFillResult: { success: false, reason: 'no receiver' } }
    });
  });

  it('does not contact the page when auto-fill is off', async () => {
    const response = await handleFetchOtp({ ...MESSAGE, autoFill: false }, createDeps());

    expect(sendTabMessage).not.toHaveBeenCalled();
    expect(response).toMatchObject({ result: { copied: true } });
  });

  it('publishes a failure the popup can show when the fetch breaks', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })));
    const response = await handleFetchOtp(MESSAGE, createDeps());

    expect(response).toMatchObject({ success: true, result: { success: false } });
    expect(store.latest_otp_result).toMatchObject({ success: false, message: expect.stringContaining('500') });
    expect(store).not.toHaveProperty('otp_request_in_flight');
    expect(writeText).not.toHaveBeenCalled();
  });
});
