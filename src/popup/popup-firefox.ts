// Firefox popup script - no imports, uses global browser from polyfill
declare const browser: any;

const RESULT_TTL_MS = 60 * 1000;
const AUTO_FILLED_RESULT_TTL_MS = 5 * 1000;
const ACCOUNT_PICKER_OPEN_KEY = 'account_picker_open';

interface OTPRequest {
  action: string;
  domain: string;
  autoFill?: boolean;
  tabId?: number;
  timestamp: number;
  source?: 'gmail' | 'sms';
}

interface OtpFillResult {
  success: boolean;
  strategy: 'segmented' | 'single' | 'focused' | 'none';
  reason?: string;
  score?: number;
}

interface LatestOtpResult {
  success: boolean;
  otp?: string;
  domain: string;
  message?: string;
  copied?: boolean;
  tabId?: number;
  autoFillResult?: OtpFillResult;
  accountEmail?: string | null;
  timestamp: number;
}

interface AccountInfo {
  email: string;
  accessToken: string;
  accessTokenExpires: number;
  refreshToken?: string;
  addedAt: number;
  lastUsedAt: number;
}

interface AccountsResponse {
  accounts: Record<string, AccountInfo>;
  activeEmail: string | null;
}

class FirefoxPopupController {
  private statusElement: HTMLElement;
  private grabButton: HTMLButtonElement;
  private smsButton: HTMLButtonElement;
  private domainElement: HTMLElement;
  private autoFillCheckbox: HTMLInputElement;
  private smsCheckbox: HTMLInputElement;
  private resultPollingInterval: number | null = null;
  private hasClosed: boolean = false;
  private settingsToggle: HTMLButtonElement;
  private overridePanel: HTMLElement;
  private overrideInput: HTMLInputElement;
  private clearOverrideBtn: HTMLButtonElement;
  private overrideStatus: HTMLElement;
  private currentWebsiteDomain: string = '';

  // Account selector elements
  private accountEmail: HTMLElement;
  private accountDropdownToggle: HTMLButtonElement;
  private accountDropdown: HTMLElement;
  private accountList: HTMLElement;
  private addAccountBtn: HTMLButtonElement;
  private isDropdownOpen: boolean = false;

  constructor() {
    this.statusElement = document.getElementById('status')!;
    this.grabButton = document.getElementById('grabOTP') as HTMLButtonElement;
    this.smsButton = document.getElementById('grabSMS') as HTMLButtonElement;
    this.domainElement = document.getElementById('currentDomain')!;
    this.autoFillCheckbox = document.getElementById('autoFillEnabled') as HTMLInputElement;
    this.smsCheckbox = document.getElementById('smsEnabled') as HTMLInputElement;
    this.settingsToggle = document.getElementById('settingsToggle') as HTMLButtonElement;
    this.overridePanel = document.getElementById('domainOverridePanel')!;
    this.overrideInput = document.getElementById('overrideDomain') as HTMLInputElement;
    this.clearOverrideBtn = document.getElementById('clearOverride') as HTMLButtonElement;
    this.overrideStatus = document.getElementById('overrideStatus')!;

    // Account selector elements
    this.accountEmail = document.getElementById('accountEmail')!;
    this.accountDropdownToggle = document.getElementById('accountDropdownToggle') as HTMLButtonElement;
    this.accountDropdown = document.getElementById('accountDropdown')!;
    this.accountList = document.getElementById('accountList')!;
    this.addAccountBtn = document.getElementById('addAccountBtn') as HTMLButtonElement;

    this.init();
  }

  private async init() {
    // Load accounts first
    await this.loadAccounts();
    await this.restoreAccountPickerState();

    await this.displayCurrentDomain();
    await this.loadAutoFillPreference();
    await this.loadSmsPreference();
    this.grabButton.addEventListener('click', () => this.handleGrabOTP());
    this.smsButton.addEventListener('click', () => this.handleGrabSmsOTP());
    this.autoFillCheckbox.addEventListener('change', () => this.saveAutoFillPreference());
    this.smsCheckbox.addEventListener('change', () => this.saveSmsPreference());

    // Domain override settings
    this.settingsToggle.addEventListener('click', () => this.toggleOverridePanel());
    this.overrideInput.addEventListener('blur', () => this.handleOverrideChange());
    this.overrideInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        this.handleOverrideChange();
        this.overrideInput.blur();
      }
    });
    this.clearOverrideBtn.addEventListener('click', () => this.handleClearOverride());

    // Account selector events
    this.accountDropdownToggle.addEventListener('click', () => this.toggleAccountDropdown());
    document.getElementById('accountRow')?.addEventListener('click', (e) => {
      if (e.target !== this.accountDropdownToggle && !this.accountDropdownToggle.contains(e.target as Node)) {
        this.toggleAccountDropdown();
      }
    });
    this.addAccountBtn.addEventListener('click', () => this.handleAddAccount());

    // Close dropdown when clicking outside
    document.addEventListener('click', (e) => {
      if (this.isDropdownOpen && !this.accountDropdown.contains(e.target as Node) &&
          !document.getElementById('accountRow')?.contains(e.target as Node)) {
        this.closeAccountDropdown();
      }
    });

    // Check for recent OTP results when popup opens (restore path)
    await this.checkForRecentResults(true);
  }

  // Account management methods
  private async loadAccounts() {
    try {
      const response = await browser.runtime.sendMessage({ action: 'getAccounts' }) as AccountsResponse;
      this.renderAccounts(response.accounts, response.activeEmail);
    } catch (error) {
      console.error('Error loading accounts:', error);
      this.accountEmail.textContent = 'Error loading accounts';
      this.accountEmail.classList.add('no-account');
    }
  }

  private renderAccounts(accounts: Record<string, AccountInfo>, activeEmail: string | null) {
    const emails = Object.keys(accounts);

    // Update main display
    if (activeEmail && accounts[activeEmail]) {
      this.accountEmail.textContent = activeEmail;
      this.accountEmail.classList.remove('no-account');
    } else if (emails.length > 0) {
      // No active but has accounts - shouldn't happen normally
      this.accountEmail.textContent = emails[0];
      this.accountEmail.classList.remove('no-account');
    } else {
      this.accountEmail.textContent = 'No account connected';
      this.accountEmail.classList.add('no-account');
    }

    // Render dropdown list
    this.accountList.replaceChildren();

    emails.forEach(email => {
      const isActive = email === activeEmail;
      const item = document.createElement('div');
      item.className = `account-item${isActive ? ' active' : ''}`;

      if (isActive) {
        const check = document.createElement('span');
        check.className = 'account-item-check';
        check.textContent = '✓';
        item.appendChild(check);
      }

      const label = document.createElement('span');
      label.className = 'account-item-email';
      label.textContent = email;

      const removeBtn = document.createElement('button');
      removeBtn.className = 'account-remove-btn';
      removeBtn.title = 'Remove account';
      removeBtn.dataset.email = email;
      removeBtn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>';

      item.append(label, removeBtn);

      // Click to switch account
      item.addEventListener('click', (e) => {
        const target = e.target as HTMLElement;
        if (!target.closest('.account-remove-btn')) {
          this.handleSwitchAccount(email);
        }
      });

      // Remove button
      removeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.handleRemoveAccount(email);
      });

      this.accountList.appendChild(item);
    });
  }

  private toggleAccountDropdown() {
    this.setAccountDropdownOpen(!this.isDropdownOpen);
  }

  private closeAccountDropdown() {
    this.setAccountDropdownOpen(false);
  }

  private setAccountDropdownOpen(open: boolean) {
    this.isDropdownOpen = open;
    this.accountDropdown.style.display = open ? 'block' : 'none';
    this.accountDropdownToggle.classList.toggle('open', open);
  }

  // The Google sign-in window takes focus, which tears the popup down.
  // Remembering that the picker was open lets the reopened popup come back to
  // the same place instead of collapsed.
  private async restoreAccountPickerState() {
    try {
      const result = await browser.storage.local.get([ACCOUNT_PICKER_OPEN_KEY]);
      if (!result[ACCOUNT_PICKER_OPEN_KEY]) return;
      await browser.storage.local.remove(ACCOUNT_PICKER_OPEN_KEY);
      this.setAccountDropdownOpen(true);
    } catch (error) {
      console.error('Error restoring account picker state:', error);
    }
  }

  private async handleAddAccount() {
    this.setAccountDropdownOpen(true);
    this.showStatus('Adding Gmail account...', 'loading');

    try {
      await browser.storage.local.set({ [ACCOUNT_PICKER_OPEN_KEY]: true });
    } catch (error) {
      console.error('Error saving account picker state:', error);
    }

    try {
      const response = await browser.runtime.sendMessage({ action: 'addAccount' });
      if (response.success) {
        this.showStatus(`Switched to ${response.email}`, 'success');
        await this.loadAccounts();
      } else {
        this.showStatus('Failed to add account', 'error');
      }
      this.setAccountDropdownOpen(true);
    } catch (error) {
      console.error('Error adding account:', error);
      this.showStatus('Error adding account', 'error');
    } finally {
      // Only reached if the popup survived the sign-in window; otherwise the
      // flag stays set for the next popup to consume.
      try {
        await browser.storage.local.remove(ACCOUNT_PICKER_OPEN_KEY);
      } catch (error) {
        console.error('Error clearing account picker state:', error);
      }
    }
  }

  private async handleSwitchAccount(email: string) {
    this.closeAccountDropdown();

    try {
      await browser.runtime.sendMessage({ action: 'setActiveAccount', email });
      await this.loadAccounts();
    } catch (error) {
      console.error('Error switching account:', error);
      this.showStatus('Error switching account', 'error');
    }
  }

  private async handleRemoveAccount(email: string) {
    if (!confirm(`Remove account ${email}?`)) {
      return;
    }

    try {
      await browser.runtime.sendMessage({ action: 'removeAccount', email });
      await this.loadAccounts();
    } catch (error) {
      console.error('Error removing account:', error);
      this.showStatus('Error removing account', 'error');
    }
  }

  private async displayCurrentDomain() {
    try {
      const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
      const tabUrl = tab?.url || tab?.pendingUrl;

      if (tabUrl) {
        this.currentWebsiteDomain = new URL(tabUrl).hostname;

        // Check for override
        const override = await this.getOverride(this.currentWebsiteDomain);

        if (override) {
          this.domainElement.textContent = `Searching: ${override}`;
          this.overrideInput.value = override;
          this.overrideStatus.textContent = `Override for ${this.currentWebsiteDomain}`;
        } else {
          this.domainElement.textContent = `Current site: ${this.currentWebsiteDomain}`;
          this.overrideInput.value = '';
          this.overrideStatus.textContent = '';
        }
      } else {
        this.domainElement.textContent = 'Click "Get OTP" to detect current site';
        this.settingsToggle.style.display = 'none';
      }
    } catch (error) {
      console.error('Error getting current domain:', error);
      this.domainElement.textContent = 'Unable to detect current site';
      this.settingsToggle.style.display = 'none';
    }
  }

  private async loadAutoFillPreference() {
    try {
      const result = await browser.storage.local.get(['autoFillEnabled']);
      this.autoFillCheckbox.checked = result.autoFillEnabled ?? true; // Default to true
    } catch (error) {
      console.error('Error loading auto-fill preference:', error);
      this.autoFillCheckbox.checked = true; // Default to true on error
    }
  }

  private async saveAutoFillPreference() {
    try {
      await browser.storage.local.set({ autoFillEnabled: this.autoFillCheckbox.checked });
    } catch (error) {
      console.error('Error saving auto-fill preference:', error);
    }
  }

  // SMS grabbing is an opt-in feature (requires the external phone->Gmail relay),
  // so the secondary button stays hidden until the user enables it here.
  private async loadSmsPreference() {
    try {
      const result = await browser.storage.local.get(['smsEnabled']);
      const enabled = result.smsEnabled ?? false; // Default to off (opt-in)
      this.smsCheckbox.checked = enabled;
      this.smsButton.style.display = enabled ? '' : 'none';
    } catch (error) {
      console.error('Error loading SMS preference:', error);
      this.smsCheckbox.checked = false;
      this.smsButton.style.display = 'none';
    }
  }

  private async saveSmsPreference() {
    try {
      await browser.storage.local.set({ smsEnabled: this.smsCheckbox.checked });
      this.smsButton.style.display = this.smsCheckbox.checked ? '' : 'none';
    } catch (error) {
      console.error('Error saving SMS preference:', error);
    }
  }

  private async handleGrabOTP() {
    // Clear any stale result first, so the first poll tick can't read a
    // lingering auto-filled success from a previous grab and close the popup
    // before the new code arrives.
    await browser.storage.local.remove('latest_otp_result');

    // Check if we have any accounts first
    const accountsResponse = await browser.runtime.sendMessage({ action: 'getAccounts' }) as AccountsResponse;
    if (Object.keys(accountsResponse.accounts).length === 0) {
      this.showStatus('Please add a Gmail account first', 'error');
      return;
    }

    this.setLoading(true);
    this.showStatus('Searching Gmail for OTP...', 'loading');

    try {
      const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
      if (!tab?.url || !tab.id) {
        throw new Error('Unable to get current tab URL or ID');
      }

      const websiteDomain = new URL(tab.url).hostname;

      // Check for domain override
      const override = await this.getOverride(websiteDomain);
      const searchDomain = override || websiteDomain;

      // If auto-fill is enabled, inject bridge immediately via background
      if (this.autoFillCheckbox.checked) {
        try {
          console.log('[Firefox Popup] Auto-fill enabled, requesting bridge injection...');
          const injectionResult = await browser.runtime.sendMessage({
            action: 'injectBridge',
            tabId: tab.id
          });

          if (!injectionResult.success) {
            throw new Error(injectionResult.error || 'Bridge injection failed');
          }

          // Wait a moment for bridge to connect
          await new Promise(resolve => setTimeout(resolve, 100));
          console.log('[Firefox Popup] Bridge injected, now fetching OTP...');
        } catch (error) {
          // Just log the error - OTP will still be copied to clipboard
          console.log('[Firefox Popup] Bridge injection skipped:', (error as Error).message);
        }
      }

      // Send OTP fetch request (fire-and-forget style for Firefox)
      browser.runtime.sendMessage({
        action: 'fetchOTP',
        domain: searchDomain,
        autoFill: this.autoFillCheckbox.checked,
        tabId: tab.id,
        timestamp: Date.now()
      } as OTPRequest);

      // Request sent, keep loading state and start polling for results
      this.startResultPolling();

    } catch (error) {
      console.error('Error sending OTP request:', error);
      this.showStatus('Error: ' + (error as Error).message, 'error');
      this.setLoading(false); // Only stop loading on error
      this.stopResultPolling();
    }
  }

  // Grab a code forwarded from SMS (subject-tagged in Gmail by the phone relay),
  // bypassing domain matching. Otherwise mirrors handleGrabOTP.
  private async handleGrabSmsOTP() {
    await browser.storage.local.remove('latest_otp_result');

    const accountsResponse = await browser.runtime.sendMessage({ action: 'getAccounts' }) as AccountsResponse;
    if (Object.keys(accountsResponse.accounts).length === 0) {
      this.showStatus('Please add a Gmail account first', 'error');
      return;
    }

    this.setLoading(true, 'sms');
    this.showStatus('Looking for a forwarded SMS code...', 'loading');

    try {
      const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) {
        throw new Error('Unable to get current tab ID');
      }

      const websiteDomain = tab.url ? new URL(tab.url).hostname : '';

      if (this.autoFillCheckbox.checked) {
        try {
          const injectionResult = await browser.runtime.sendMessage({
            action: 'injectBridge',
            tabId: tab.id
          });
          if (!injectionResult.success) {
            throw new Error(injectionResult.error || 'Bridge injection failed');
          }
          await new Promise(resolve => setTimeout(resolve, 100));
        } catch (error) {
          console.log('[Firefox Popup] Bridge injection skipped:', (error as Error).message);
        }
      }

      browser.runtime.sendMessage({
        action: 'fetchOTP',
        source: 'sms',
        domain: websiteDomain,
        autoFill: this.autoFillCheckbox.checked,
        tabId: tab.id,
        timestamp: Date.now()
      } as OTPRequest);

      this.startResultPolling();
    } catch (error) {
      console.error('Error sending SMS OTP request:', error);
      this.showStatus('Error: ' + (error as Error).message, 'error');
      this.setLoading(false);
      this.stopResultPolling();
    }
  }

  // Called both as a fresh-open restore (isRestore=true, from init) and as the
  // active poll while a grab is in flight (isRestore=false, from polling).
  private async checkForRecentResults(isRestore: boolean = false) {
    try {
      const stored = await browser.storage.local.get('latest_otp_result');
      const result = stored['latest_otp_result'] as LatestOtpResult | undefined;
      if (!result) return;

      // Drop anything past the 1-minute window.
      if (Date.now() - result.timestamp >= RESULT_TTL_MS) {
        await browser.storage.local.remove('latest_otp_result');
        return;
      }

      const autoFilled = this.isAutoFilledResult(result);

      if (!isRestore) {
        // Active path: the result just landed while the popup is open & polling.
        this.setLoading(false);
        this.stopResultPolling();
        const copied = await this.displayResult(result);

        if (autoFilled) {
          // Stay open if the copy failed, so the Copy button is reachable.
          if (copied && !this.hasClosed) {
            this.hasClosed = true;
            await this.returnFocusToPageAndClose(result.tabId);
          }
          // Leave the result in storage so the 5s same-tab restore can find it.
          return;
        }

        await browser.storage.local.remove('latest_otp_result');
        return;
      }

      // Restore path: the popup opened fresh and found a recent result.
      this.setLoading(false);
      this.stopResultPolling();

      if (autoFilled) {
        const fresh = Date.now() - result.timestamp <= AUTO_FILLED_RESULT_TTL_MS;
        if (fresh && await this.isSamePageAsResult(result)) {
          // Re-show the auto-filled result, but do NOT close again.
          await this.displayResult(result);
        } else {
          await browser.storage.local.remove('latest_otp_result');
        }
        return;
      }

      await this.displayResult(result);
      await browser.storage.local.remove('latest_otp_result');
    } catch (error) {
      console.log('Could not check recent results:', error);
    }
  }

  // Returns whether the code is on the clipboard.
  private async displayResult(result: LatestOtpResult): Promise<boolean> {
    if (!result.success || !result.otp) {
      this.showStatus(result.message || 'No OTP found in recent emails', 'error');
      return false;
    }

    // The background normally copies the code; retry here if it could not.
    const copied = result.copied === true || await this.copyToClipboard(result.otp);
    this.showOtp(result.otp, copied, this.isAutoFilledResult(result));
    return copied;
  }

  private showOtp(otp: string, copied: boolean, autoFilled: boolean) {
    const outcome = [autoFilled && 'auto-filled', copied && 'copied'].filter(Boolean).join(' & ');
    this.showStatus(outcome ? `OTP: ${otp} (${outcome})` : `OTP: ${otp}`, 'success');
    if (copied) return;

    const copyButton = document.createElement('button');
    copyButton.type = 'button';
    copyButton.className = 'copy-button';
    copyButton.textContent = 'Copy code';
    copyButton.addEventListener('click', async () => {
      if (await this.copyToClipboard(otp)) {
        this.showOtp(otp, true, autoFilled);
      } else {
        copyButton.textContent = 'Copy failed. Try again';
      }
    });
    this.statusElement.appendChild(copyButton);
  }

  private async copyToClipboard(text: string): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (error) {
      console.error('[Firefox Popup] Failed to copy to clipboard:', error);
      return false;
    }
  }

  private isAutoFilledResult(result: LatestOtpResult): boolean {
    return result.success && Boolean(result.otp) && result.autoFillResult?.success === true;
  }

  // tabId-only same-page guard: "same page" means "same tab".
  private async isSamePageAsResult(result: LatestOtpResult): Promise<boolean> {
    if (result.tabId === undefined) return true;
    try {
      const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
      return tab?.id === result.tabId;
    } catch {
      return false;
    }
  }

  private async returnFocusToPageAndClose(tabId?: number) {
    try {
      if (tabId !== undefined) await browser.tabs.update(tabId, { active: true });
    } catch (error) {
      console.log('Could not refocus page after auto-fill:', error);
    } finally {
      window.close();
    }
  }

  private async clearBadge() {
    try {
      await browser.browserAction.setBadgeText({ text: '' });
      await browser.browserAction.setTitle({ title: 'Grab OTP from Gmail' });
    } catch (error) {
      console.log('Could not clear badge:', error);
    }
  }

  private startResultPolling() {
    // Poll every 500ms for results while loading
    this.resultPollingInterval = window.setInterval(async () => {
      await this.checkForRecentResults(false);
    }, 500);

    // Stop polling after 30 seconds to avoid infinite polling
    setTimeout(() => {
      this.stopResultPolling();
    }, 30000);
  }

  private stopResultPolling() {
    if (this.resultPollingInterval) {
      clearInterval(this.resultPollingInterval);
      this.resultPollingInterval = null;
    }
  }



  private showStatus(message: string, type: 'loading' | 'success' | 'error') {
    this.statusElement.textContent = message;
    this.statusElement.className = `status ${type}`;
    this.statusElement.style.display = 'block';
  }

  private setLoading(isLoading: boolean, active: 'gmail' | 'sms' = 'gmail') {
    this.grabButton.disabled = isLoading;
    this.smsButton.disabled = isLoading;
    this.grabButton.textContent = isLoading && active === 'gmail' ? 'Searching...' : 'Get OTP from Gmail';
    this.smsButton.textContent = isLoading && active === 'sms' ? 'Searching...' : 'Grab SMS code';
  }

  // Domain override methods
  private async getOverride(websiteDomain: string): Promise<string | null> {
    try {
      const result = await browser.storage.local.get(['domain_overrides']);
      const overrides = result.domain_overrides || {};
      return overrides[websiteDomain] || null;
    } catch (error) {
      console.error('Error getting domain override:', error);
      return null;
    }
  }

  private async saveOverride(websiteDomain: string, emailDomain: string): Promise<void> {
    try {
      const result = await browser.storage.local.get(['domain_overrides']);
      const overrides = result.domain_overrides || {};
      overrides[websiteDomain] = emailDomain;
      await browser.storage.local.set({ domain_overrides: overrides });
    } catch (error) {
      console.error('Error saving domain override:', error);
    }
  }

  private async clearOverride(websiteDomain: string): Promise<void> {
    try {
      const result = await browser.storage.local.get(['domain_overrides']);
      const overrides = result.domain_overrides || {};
      delete overrides[websiteDomain];
      await browser.storage.local.set({ domain_overrides: overrides });
    } catch (error) {
      console.error('Error clearing domain override:', error);
    }
  }

  private toggleOverridePanel() {
    const isHidden = this.overridePanel.style.display === 'none';
    this.overridePanel.style.display = isHidden ? 'block' : 'none';
    if (isHidden) {
      this.overrideInput.focus();
    }
  }

  private async handleOverrideChange() {
    const value = this.overrideInput.value.trim().toLowerCase();

    if (!this.currentWebsiteDomain) return;

    if (!value) {
      // Empty input - clear override
      await this.clearOverride(this.currentWebsiteDomain);
      this.domainElement.textContent = `Current site: ${this.currentWebsiteDomain}`;
      this.overrideStatus.textContent = '';
      return;
    }

    // Basic validation - should have at least one dot and no spaces
    if (!value.includes('.') || value.includes(' ')) {
      this.overrideStatus.textContent = 'Enter a valid domain (e.g., example.com)';
      this.overrideStatus.style.color = '#c62828';
      return;
    }

    // Don't save if same as detected domain
    if (value === this.currentWebsiteDomain) {
      await this.clearOverride(this.currentWebsiteDomain);
      this.domainElement.textContent = `Current site: ${this.currentWebsiteDomain}`;
      this.overrideStatus.textContent = '';
      return;
    }

    await this.saveOverride(this.currentWebsiteDomain, value);
    this.domainElement.textContent = `Searching: ${value}`;
    this.overrideStatus.textContent = `Override for ${this.currentWebsiteDomain}`;
    this.overrideStatus.style.color = '#2e7d32';
  }

  private async handleClearOverride() {
    if (!this.currentWebsiteDomain) return;

    await this.clearOverride(this.currentWebsiteDomain);
    this.overrideInput.value = '';
    this.domainElement.textContent = `Current site: ${this.currentWebsiteDomain}`;
    this.overrideStatus.textContent = '';
  }

}

document.addEventListener('DOMContentLoaded', () => {
  new FirefoxPopupController();
});

export {};
