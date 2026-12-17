/** Full-page navigation (e.g. to Google's consent screen). Isolated so tests can replace it. */
export function navigate(url: string): void {
  window.location.assign(url);
}

/** Opens a URL in a new tab without giving it access to this window (e.g. a Telegram deep link). */
export function openInNewTab(url: string): void {
  window.open(url, "_blank", "noopener");
}
