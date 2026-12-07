# VPN OTP Watcher

Standalone Windows background watcher that monitors your Medi Assist Gmail (`alert@mediassist.in`) using a dedicated headless Microsoft Edge profile, copies fresh OTPs (received within the last 1 minute) directly to your Windows clipboard, and displays a Windows Toast notification with the OTP code.

## Features

- **Works even when MS Edge is closed:** Uses a dedicated persistent Edge profile in `%LOCALAPPDATA%\VpnOtpWatcher\edge-profile`.
- **No OAuth or App Passwords required:** Signs in via standard Microsoft Edge browser session.
- **Unread status untouched:** Reads the OTP directly from the Gmail search row snippet without opening emails.
- **Freshness & deduplication:** Only copies unseen OTPs from `alert@mediassist.in` that arrived within the last 1 minute (never copies expired codes > 1 min old).
- **System Tray controls:**
  - **Double-click tray icon** or **Copy Latest OTP Now**: Force-copies the most recent OTP from `alert@mediassist.in`.
  - **Pause / Resume Watching**
  - **Sign In / Open Gmail**: Opens a visible Edge window for one-time sign-in (or if your corporate SSO session expires).
  - **Start Automatically on Login**: Toggles Windows startup (`HKCU\...\Run\VpnOtpWatcher`).
  - **Open Data & Logs Folder**: Opens `%LOCALAPPDATA%\VpnOtpWatcher`.

## First-Time Setup

1. Run `setup-and-start.ps1` (or double-click `start-hidden.vbs`) to launch the watcher in your Windows system tray.
2. When prompted with **"Gmail Sign-in Required"**, right-click the **OTP** tray icon near your Windows clock and click **Sign In / Open Gmail**.
3. Sign in to your Medi Assist Gmail account in the Edge window that opens, wait for your inbox to load, and **close that Edge window**.
4. The watcher automatically resumes in headless background mode. Whenever an OTP email arrives from `alert@mediassist.in`, it copies the code to your clipboard and shows `Copied VPN OTP: <code >`.

## Testing

```powershell
npm test
```
