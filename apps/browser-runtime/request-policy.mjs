const ALLOWED_BROWSER_METHODS = new Set(["GET", "HEAD"]);

export function isAllowedBrowserRequestMethod(method) {
  return typeof method === "string" && ALLOWED_BROWSER_METHODS.has(method.toUpperCase());
}
