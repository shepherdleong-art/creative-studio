export const IMAGE_DOWNLOAD_RECOVERY_MAX_AUTO_RETRIES = 3;
// The persisted counter includes the first failed download, so three automatic
// retries allow four failed attempts in total.
export const IMAGE_DOWNLOAD_RECOVERY_MAX_ATTEMPTS = IMAGE_DOWNLOAD_RECOVERY_MAX_AUTO_RETRIES + 1;
export const IMAGE_DOWNLOAD_RECOVERY_DELAYS_MS = [5_000, 15_000, 60_000] as const;

/** Gateway statuses that may recover without operator intervention. */
export function isRetryableGatewayDownloadStatus(status: number): boolean {
  return [408, 425, 429, 500, 502, 503, 504].includes(status);
}
