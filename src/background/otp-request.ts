// Shared OTP request handling for Chrome and Safari: fetch the code, copy it,
// fill it, and publish the result.
//
// Both browsers ship the same popup (popup.ts), which imports the message and
// result types below. Keeping the background side here too means one browser
// cannot drift from what the popup expects without failing the type check.
//
// popup.ts must import only types from this file: a runtime import would make
// the bundler split it into a chunk that the extension pages do not load.

import type { OtpFillResult } from '../content/otp-finder';
import { getGmailMessageSubject, getGmailMessageTextContent, type GmailMessageWithPayload } from './gmail-message-text';
import { buildSenderQuery } from './gmail-query';
import { extractOtpFromText } from './otp-extractor';
import { fetchSmsOtpWithToken } from './sms-otp';

export type OtpSource = 'gmail' | 'sms';

export interface FetchOtpMessage {
  action: 'fetchOTP';
  domain: string;
  websiteDomain?: string;
  autoFill?: boolean;
  tabId?: number;
  frameIds?: number[];
  requestId?: string;
  source?: OtpSource;
}

export interface LatestOtpResult {
  requestId: string;
  success: boolean;
  otp?: string;
  // Whether the background already put the code on the clipboard. When it could
  // not, the popup copies instead.
  copied?: boolean;
  domain: string;
  websiteDomain?: string;
  tabId?: number;
  // Only populated for failures; the popup composes its own success copy.
  message?: string;
  autoFillResult?: OtpFillResult;
  accountEmail?: string | null;
  timestamp: number;
}

export type FetchOtpResponse =
  | { success: true; requestId: string; result: LatestOtpResult }
  | { success: false; error: string };

// Marker the popup reads on reopen so a request interrupted by an interactive
// re-auth (which closes the popup) is shown as in-progress instead of being
// restarted with a second click.
export interface InFlightRequest {
  requestId: string;
  websiteDomain: string;
  startedAt: number;
}

export interface OtpAccountSource {
  getActiveAccountToken(): Promise<{ token: string; email: string } | null>;
  getActiveAccountEmail(): Promise<string | null>;
  hasAccounts(): Promise<boolean>;
}

export interface OtpRequestDependencies {
  accounts: OtpAccountSource;
  storage: {
    get(keys: string | string[]): Promise<Record<string, unknown>>;
    set(items: Record<string, unknown>): Promise<void>;
    remove(keys: string | string[]): Promise<void>;
  };
  sendTabMessage(tabId: number, message: unknown, options?: { frameId: number }): Promise<unknown>;
}

interface OtpRequestContext {
  requestId: string;
  tabId?: number;
  frameIds: number[];
  websiteDomain: string;
  searchDomain: string;
  autoFill: boolean;
  source: OtpSource;
}

interface OtpResponse {
  success: boolean;
  otp?: string;
  error?: string;
}

type GmailMessage = GmailMessageWithPayload & { snippet?: string };

const LATEST_RESULT_KEY = 'latest_otp_result';
const IN_FLIGHT_KEY = 'otp_request_in_flight';

async function gmailGet<T>(url: string, token: string): Promise<T> {
  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    }
  });

  if (!response.ok) {
    throw new Error(`Gmail API error: ${response.status} - ${await response.text()}`);
  }

  return await response.json() as T;
}

async function fetchDomainOtp(token: string, email: string, domain: string): Promise<OtpResponse> {
  const base = `https://www.googleapis.com/gmail/v1/users/${encodeURIComponent(email)}/messages`;
  const query = `${buildSenderQuery(domain)} newer_than:30m`;
  const list = await gmailGet<{ messages?: Array<{ id: string }> }>(
    `${base}?q=${encodeURIComponent(query)}&maxResults=10`,
    token
  );

  const messages = list.messages || [];
  if (messages.length === 0) {
    return { success: false, error: `No recent emails found for ${domain}` };
  }

  for (const { id } of messages.slice(0, 5)) {
    const message = await gmailGet<GmailMessage>(`${base}/${id}`, token);
    const otp = extractOtpFromText(
      `${getGmailMessageSubject(message)}\n${message.snippet || ''}\n${getGmailMessageTextContent(message)}`
    );
    if (otp) return { success: true, otp };
  }

  return { success: false, error: 'No OTP found in recent emails' };
}

async function fetchOtp(request: OtpRequestContext, accounts: OtpAccountSource): Promise<OtpResponse> {
  const tokenInfo = await accounts.getActiveAccountToken();
  if (!tokenInfo) {
    return {
      success: false,
      error: await accounts.hasAccounts()
        ? 'Gmail authentication expired. Please re-authenticate.'
        : 'No Gmail account configured. Click extension icon to add an account.'
    };
  }

  return request.source === 'sms'
    ? fetchSmsOtpWithToken(tokenInfo.token, tokenInfo.email)
    : fetchDomainOtp(tokenInfo.token, tokenInfo.email, request.searchDomain);
}

function createRequestContext(message: FetchOtpMessage): OtpRequestContext {
  return {
    requestId: message.requestId || crypto.randomUUID(),
    tabId: message.tabId,
    frameIds: Array.from(new Set(message.frameIds || [])).filter(frameId => frameId >= 0),
    websiteDomain: message.websiteDomain || message.domain,
    searchDomain: message.domain,
    autoFill: Boolean(message.autoFill && message.tabId),
    source: message.source === 'sms' ? 'sms' : 'gmail'
  };
}

// Copying here means the code survives the popup closing early. Chrome only
// allows it from version 157, and other browsers may not expose a clipboard to
// background workers at all, so a false result hands the job to the popup.
async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (error) {
    console.log('[OTP Request] Background copy unavailable; leaving it to the popup:', error);
    return false;
  }
}

async function sendOtpToBridge(
  request: OtpRequestContext,
  otp: string,
  sendTabMessage: OtpRequestDependencies['sendTabMessage']
): Promise<OtpFillResult> {
  if (!request.tabId) {
    return { success: false, strategy: 'none', reason: 'missing-tab' };
  }

  // Try each known frame in turn, then an untargeted send as a last resort.
  const targets = [...request.frameIds.map(frameId => ({ frameId })), undefined];
  let lastError: unknown;

  for (const target of targets) {
    try {
      const response = await sendTabMessage(
        request.tabId,
        { action: 'fillOTP', otp },
        target
      ) as OtpFillResult | undefined;

      if (response?.success) return response;
      lastError = response?.reason ?? 'bridge-returned-false';
    } catch (error) {
      lastError = error;
    }
  }

  const reason = lastError instanceof Error ? lastError.message : String(lastError);
  return { success: false, strategy: 'none', reason };
}

async function buildResult(request: OtpRequestContext, deps: OtpRequestDependencies): Promise<LatestOtpResult> {
  const base = {
    requestId: request.requestId,
    domain: request.searchDomain,
    websiteDomain: request.websiteDomain,
    ...(request.tabId !== undefined ? { tabId: request.tabId } : {})
  };

  try {
    const response = await fetchOtp(request, deps.accounts);
    const accountEmail = await deps.accounts.getActiveAccountEmail();

    if (!response.success || !response.otp) {
      return {
        ...base,
        success: false,
        message: response.error || `No OTP found in recent emails for ${request.searchDomain}`,
        accountEmail,
        timestamp: Date.now()
      };
    }

    // Copy before filling, so a missed fill still leaves the code available.
    const copied = await copyToClipboard(response.otp);
    const autoFillResult = request.autoFill
      ? await sendOtpToBridge(request, response.otp, deps.sendTabMessage)
      : undefined;

    return {
      ...base,
      success: true,
      otp: response.otp,
      copied,
      autoFillResult,
      accountEmail,
      timestamp: Date.now()
    };
  } catch (error) {
    console.error('[OTP Request] Failed:', error);
    return {
      ...base,
      success: false,
      message: `Error: ${(error as Error).message}`,
      timestamp: Date.now()
    };
  }
}

/**
 * Handle a popup's fetchOTP message. Resolves after the full fetch + (optional)
 * re-auth + copy + fill cycle, and never rejects. If an interactive re-auth
 * closed the popup, the response is dropped and the popup recovers the stored
 * result on its next open instead.
 */
export async function handleFetchOtp(
  message: FetchOtpMessage,
  deps: OtpRequestDependencies
): Promise<FetchOtpResponse> {
  const request = createRequestContext(message);

  try {
    const marker: InFlightRequest = {
      requestId: request.requestId,
      websiteDomain: request.websiteDomain,
      startedAt: Date.now()
    };
    await deps.storage.set({ [IN_FLIGHT_KEY]: marker });

    const result = await buildResult(request, deps);

    // Store the result before clearing the in-flight marker, so a reopened
    // popup never observes a gap with neither value present.
    await deps.storage.set({ [LATEST_RESULT_KEY]: result });
    await clearInFlight(request.requestId, deps.storage);

    return { success: true, requestId: request.requestId, result };
  } catch (error) {
    console.error('[OTP Request] Could not record the request:', error);
    return { success: false, error: (error as Error).message };
  }
}

async function clearInFlight(requestId: string, storage: OtpRequestDependencies['storage']): Promise<void> {
  const stored = await storage.get([IN_FLIGHT_KEY]);
  const current = stored[IN_FLIGHT_KEY] as InFlightRequest | undefined;
  if (!current || current.requestId === requestId) {
    await storage.remove(IN_FLIGHT_KEY);
  }
}
