// Capture transport failures separately from failed UI assertions. Some
// navigations intentionally cancel lazy imports when a sheet closes.
export function monitorWorkspace(page, errors) {
  const assetFailures = [];
  // A failed lazy import can leave the bare App mounted without the demo
  // shell. Surface that failure even when an inbox assertion still passes.
  page.on('console', (message) => {
    if (message.text().includes('[MailVault demo] bootstrap fallback')) errors.push(message.text());
  });
  page.on('requestfailed', (request) => {
    if (!['script', 'stylesheet'].includes(request.resourceType())) return;
    const reason = request.failure()?.errorText;
    if (reason !== 'net::ERR_ABORTED') assetFailures.push(reason + ' ' + request.url());
  });
  page.on('response', (response) => {
    if (response.status() >= 400 && ['script', 'stylesheet'].includes(response.request().resourceType()))
      assetFailures.push(response.status() + ' ' + response.url());
  });
  return assetFailures;
}
