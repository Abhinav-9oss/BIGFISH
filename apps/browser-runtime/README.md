# Legacy remote browser runtime — disabled

This Playwright/Chromium service is retained for historical development and is not part of BIGFISH's local-only execution architecture.

The BIGFISH API deliberately rejects remote browser execution with `REMOTE_BROWSER_EXECUTION_DISABLED`. Do not deploy this service, configure its URL/token on the API, or enable Cloudflare Browser Run/CDP adapters.

The current browser-local Qwen model does not have website navigation or page-inspection tools. Tasks requiring live web research must report that limitation honestly. A future local browser integration must run on the user's own device, use explicit browser permissions, validate every origin and navigation, default to read-only behavior, and pass an independent security review before release.
