/** Full-page navigation (e.g. to Google's consent screen). Isolated so tests can replace it. */
export function navigate(url: string): void {
  window.location.assign(url);
}

/**
 * Opens an empty tab. Call it synchronously in the click handler: popup blockers allow it there, but not after an `await`.
 * The caller sets its location later. Null when the browser blocked the popup.
 */
export function openBlankTab(): Window | null {
  const tab = window.open("about:blank", "_blank");
  // `noopener` would make window.open return null, so detach the tab from this window by hand.
  if (tab) tab.opener = null;
  return tab;
}
