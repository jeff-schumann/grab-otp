// Chrome background script - owns Gmail fetches, OAuth, and resilient OTP request processing.

import { AccountManager, TOKEN_REFRESH_ALARM } from '../shared/account-manager';
import { handleFetchOtp, type FetchOtpMessage } from './otp-request';

declare const __CHROME_CLIENT_ID__: string;
declare const __CHROME_CLIENT_SECRET__: string;

interface AccountsResponse {
  accounts: Record<string, AccountInfo>;
  activeEmail: string | null;
}

interface AccountInfo {
  email: string;
  accessToken: string;
  accessTokenExpires: number;
  refreshToken?: string;
  grantedScopes?: string;
  addedAt: number;
  lastUsedAt: number;
}

const chromeIdentity = {
  getRedirectURL: () => chrome.identity.getRedirectURL(),
  launchWebAuthFlow: (details: { url: string; interactive: boolean }): Promise<string> => {
    return new Promise((resolve, reject) => {
      chrome.identity.launchWebAuthFlow(details, responseUrl => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else {
          resolve(responseUrl || '');
        }
      });
    });
  }
};

const chromeStorage = {
  local: {
    get: (keys: string | string[]): Promise<Record<string, unknown>> => {
      return new Promise(resolve => {
        const get = chrome.storage.local.get as (this: chrome.storage.StorageArea, storageKeys: string | string[], callback: (items: Record<string, unknown>) => void) => void;
        get.call(chrome.storage.local, keys, resolve);
      });
    },
    set: (items: Record<string, unknown>): Promise<void> => {
      return new Promise(resolve => chrome.storage.local.set(items, resolve));
    },
    remove: (keys: string | string[]): Promise<void> => {
      return new Promise(resolve => chrome.storage.local.remove(keys, resolve));
    }
  }
};

const accountManager = new AccountManager(
  chromeStorage,
  chromeIdentity,
  __CHROME_CLIENT_ID__,
  __CHROME_CLIENT_SECRET__
);

chrome.runtime.onMessage.addListener((message: { action?: string } & Record<string, unknown>, _sender, sendResponse) => {
  if (message.action === 'getAccounts') {
    (async () => {
      const accounts = await accountManager.getAllAccounts();
      const activeEmail = await accountManager.getActiveAccountEmail();
      sendResponse({ accounts, activeEmail } satisfies AccountsResponse);
    })();
    return true;
  }

  if (message.action === 'addAccount') {
    (async () => {
      const email = await accountManager.addAccount();
      if (email) await scheduleTokenRefresh();
      sendResponse({ success: Boolean(email), email });
    })();
    return true;
  }

  if (message.action === 'removeAccount') {
    (async () => {
      await accountManager.removeAccount(message.email as string);
      sendResponse({ success: true });
    })();
    return true;
  }

  if (message.action === 'setActiveAccount') {
    (async () => {
      await accountManager.setActiveAccount(message.email as string);
      sendResponse({ success: true });
    })();
    return true;
  }

  if (message.action === 'fetchOTP') {
    void handleFetchOtp(message as unknown as FetchOtpMessage, {
      accounts: accountManager,
      storage: chromeStorage.local,
      sendTabMessage: (tabId, tabMessage, options) => options
        ? chrome.tabs.sendMessage(tabId, tabMessage, options)
        : chrome.tabs.sendMessage(tabId, tabMessage)
    }).then(sendResponse);
    return true;
  }

  return false;
});

// Inline version check (avoid ES module imports for Chrome).
async function checkForUpdates(currentVersion: string): Promise<void> {
  try {
    const cached = await chromeStorage.local.get(['version_check']);
    const cachedVersion = cached.version_check as { lastChecked?: number } | undefined;
    if (cachedVersion?.lastChecked && Date.now() - cachedVersion.lastChecked < 24 * 60 * 60 * 1000) {
      return;
    }

    const response = await fetch('https://api.github.com/repos/jeff-schumann/grab-otp/releases/latest', {
      headers: { Accept: 'application/vnd.github.v3+json' }
    });

    if (!response.ok) {
      console.log('Version check: GitHub API returned', response.status);
      return;
    }

    const release = await response.json() as { tag_name?: string };
    const latestVersion = (release.tag_name || currentVersion).replace(/^v/, '');
    const currentParts = currentVersion.split('.').map((n: string) => parseInt(n, 10));
    const latestParts = latestVersion.split('.').map((n: string) => parseInt(n, 10));
    let updateAvailable = false;

    for (let i = 0; i < Math.max(currentParts.length, latestParts.length); i += 1) {
      const current = currentParts[i] || 0;
      const latest = latestParts[i] || 0;
      if (current < latest) {
        updateAvailable = true;
        break;
      }
      if (current > latest) break;
    }

    const versionInfo = {
      current: currentVersion,
      latest: latestVersion,
      updateAvailable,
      lastChecked: Date.now()
    };

    await chromeStorage.local.set({ version_check: versionInfo });
    console.log('Version check:', versionInfo);
  } catch (error) {
    console.log('Version check failed (non-critical):', error);
  }
}

async function scheduleTokenRefresh(): Promise<void> {
  const delayMinutes = await accountManager.getNextRefreshDelay();
  if (delayMinutes > 0) {
    chrome.alarms.create(TOKEN_REFRESH_ALARM, { delayInMinutes: delayMinutes });
    console.log(`[Chrome Background] Token refresh alarm scheduled in ${delayMinutes} minutes`);
  }
}

chrome.alarms.onAlarm.addListener(async alarm => {
  if (alarm.name === TOKEN_REFRESH_ALARM) {
    console.log('[Chrome Background] Token refresh alarm fired');
    const nextDelay = await accountManager.refreshExpiringTokens();
    if (nextDelay > 0) {
      chrome.alarms.create(TOKEN_REFRESH_ALARM, { delayInMinutes: nextDelay });
      console.log(`[Chrome Background] Next refresh alarm in ${nextDelay} minutes`);
    }
  }
});

async function initialize(): Promise<void> {
  console.log('[Chrome Background] Initializing...');

  const migrated = await accountManager.migrateFromSingleAccount();
  if (migrated) {
    console.log('[Chrome Background] Migration from single-account completed');
  }

  await scheduleTokenRefresh();

  const manifest = chrome.runtime.getManifest();
  void checkForUpdates(manifest.version);
}

chrome.runtime.onInstalled.addListener(async () => {
  console.log('Extension installed/updated');
  await initialize();
});

chrome.runtime.onStartup.addListener(async () => {
  console.log('Browser startup');
  await initialize();
});
