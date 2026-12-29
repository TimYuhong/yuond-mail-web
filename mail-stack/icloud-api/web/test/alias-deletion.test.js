import assert from "node:assert/strict";
import test from "node:test";

import {
  deleteAliasesSequentially,
  isAliasBatchSelectable,
  shouldStopAliasBatchDelete,
} from "../src/utils/aliasDeletion.js";

test("alias deletion runs strictly in order with one request in flight", async () => {
  const order = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const result = await deleteAliasesSequentially([1, 2, 3], async (item) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await Promise.resolve();
    order.push(item);
    inFlight -= 1;
  });

  assert.deepEqual(order, [1, 2, 3]);
  assert.equal(maxInFlight, 1);
  assert.deepEqual(result.deleted, [1, 2, 3]);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.skipped, []);
  assert.equal(result.stopped, false);
  assert.equal(result.stopError, null);
  assert.equal(result.stopItem, null);
  assert.equal(result.stopIndex, -1);
});

test("alias deletion keeps going after an independent item failure", async () => {
  const attempted = [];
  const aliases = [{ id: 1 }, { id: 2 }, { id: 3 }];

  const result = await deleteAliasesSequentially(aliases, async (item) => {
    attempted.push(item.id);
    if (item.id === 2) throw new Error("one alias failed");
  });

  assert.deepEqual(attempted, [1, 2, 3]);
  assert.deepEqual(result.deleted.map((item) => item.id), [1, 3]);
  assert.deepEqual(result.failed.map(({ item }) => item.id), [2]);
  assert.deepEqual(result.skipped, []);
});

test("alias deletion stops after a blocking failure without retrying", async () => {
  const attempted = [];
  const aliases = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }];

  const result = await deleteAliasesSequentially(
    aliases,
    async (item) => {
      attempted.push(item.id);
      if (item.id === 2) {
        const error = new Error("Apple rate limited");
        error.code = "APPLE_RATE_LIMITED";
        throw error;
      }
    },
    { stopOnError: shouldStopAliasBatchDelete },
  );

  assert.deepEqual(attempted, [1, 2]);
  assert.deepEqual(result.deleted.map((item) => item.id), [1]);
  assert.deepEqual(result.failed.map(({ item }) => item.id), [2]);
  assert.deepEqual(result.skipped.map((item) => item.id), [3, 4]);
  assert.equal(result.stopped, true);
  assert.equal(result.stopError?.code, "APPLE_RATE_LIMITED");
  assert.equal(result.stopItem?.id, 2);
  assert.equal(result.stopIndex, 1);
});

test("batch selection includes deletable aliases without OTP URLs but excludes pending aliases", () => {
  assert.equal(
    isAliasBatchSelectable({ id: 1, enabled: true, address: "no-url@example.com" }),
    true,
  );
  assert.equal(
    isAliasBatchSelectable({
      id: 2,
      address: "pending@example.com",
      lastSyncError: "APPLE_ALIAS_CONFIRMATION_PENDING",
    }),
    false,
  );
  assert.equal(isAliasBatchSelectable({ address: "missing-id@example.com" }), false);
});

test("batch deletion stops for global authentication, Apple, transport, and service failures", () => {
  for (const code of [
    "AUTH_REQUIRED",
    "SESSION_EXPIRED",
    "CSRF_INVALID",
    "APPLE_CREDENTIALS_INVALID",
    "APPLE_VERIFICATION_INVALID",
    "APPLE_FLOW_EXPIRED",
    "APPLE_ACCOUNT_ACTION_REQUIRED",
    "APPLE_RATE_LIMITED",
    "APPLE_UPSTREAM_ERROR",
    "APPLE_ACCOUNT_MISMATCH",
    "ALIAS_OWNERSHIP_CONFLICT",
  ]) {
    assert.equal(
      shouldStopAliasBatchDelete({ code, status: 409 }),
      true,
      `${code} must stop the batch`,
    );
  }

  for (const status of [0, 401, 403, 429, 500, 503]) {
    assert.equal(
      shouldStopAliasBatchDelete({ code: "UNKNOWN", status }),
      true,
      `HTTP ${status} must stop the batch`,
    );
  }
});

test("batch deletion may continue after an independent alias failure", () => {
  assert.equal(
    shouldStopAliasBatchDelete({ code: "NOT_FOUND", status: 404 }),
    false,
  );
  assert.equal(
    shouldStopAliasBatchDelete({
      code: "ALIAS_CONFIRMATION_PENDING",
      status: 409,
    }),
    false,
  );
});
