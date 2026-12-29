export async function deleteAliasesSequentially(
  items,
  deleteOne,
  { stopOnError = () => false } = {},
) {
  if (typeof deleteOne !== "function") {
    throw new TypeError("deleteOne must be a function");
  }

  const queue = Array.isArray(items) ? [...items] : [];
  const deleted = [];
  const failed = [];
  const skipped = [];
  let stopError = null;
  let stopItem = null;
  let stopIndex = -1;

  for (let index = 0; index < queue.length; index += 1) {
    const item = queue[index];
    try {
      await deleteOne(item);
      deleted.push(item);
    } catch (error) {
      failed.push({ item, error });
      if (stopOnError(error, item)) {
        stopError = error;
        stopItem = item;
        stopIndex = index;
        skipped.push(...queue.slice(index + 1));
        break;
      }
    }
  }

  return {
    deleted,
    failed,
    skipped,
    stopped: stopIndex >= 0,
    stopError,
    stopItem,
    stopIndex,
  };
}

export function isAliasBatchSelectable(item) {
  return Boolean(
    item?.id &&
      !(
        !item?.enabled &&
        String(item?.lastSyncError || "").trim() ===
          "APPLE_ALIAS_CONFIRMATION_PENDING"
      ),
  );
}

const ALIAS_BATCH_DELETE_STOP_CODES = new Set([
  "AUTH_REQUIRED",
  "SESSION_EXPIRED",
  "CSRF_INVALID",
  "APPLE_LOGIN_REQUIRED",
  "APPLE_AUTH_REQUIRED",
  "APPLE_SESSION_EXPIRED",
  "APPLE_CREDENTIALS_INVALID",
  "APPLE_VERIFICATION_INVALID",
  "APPLE_FLOW_EXPIRED",
  "APPLE_ACCOUNT_ACTION_REQUIRED",
  "APPLE_RATE_LIMITED",
  "APPLE_UPSTREAM_ERROR",
  "APPLE_FORWARDING_TARGET_MISSING",
  "APPLE_ACCOUNT_MISMATCH",
  "ACCOUNT_CHANGED",
  "ALIAS_OWNERSHIP_CONFLICT",
  "NETWORK_ERROR",
  "GATEWAY_TIMEOUT",
  "SERVICE_UNAVAILABLE",
  "INVALID_RESPONSE",
  "INTERNAL_ERROR",
]);

export function shouldStopAliasBatchDelete(error) {
  const status = Number(error?.status || 0);
  return (
    ALIAS_BATCH_DELETE_STOP_CODES.has(String(error?.code || "")) ||
    status === 0 ||
    status === 401 ||
    status === 403 ||
    status === 429 ||
    status >= 500
  );
}
