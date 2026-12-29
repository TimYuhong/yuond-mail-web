import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const viewPath = new URL("../src/views/AccountDetailView.vue", import.meta.url);

function functionBody(source, signature) {
  const start = source.indexOf(signature);
  assert.notEqual(start, -1, `missing ${signature}`);
  const opening = source.indexOf("{", start);
  assert.notEqual(opening, -1, `missing body for ${signature}`);
  let depth = 0;
  for (let index = opening; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(opening, index + 1);
    }
  }
  assert.fail(`unterminated body for ${signature}`);
}

function autoCreationErrorFormatter(source) {
  const messagesMatch = source.match(
    /const AUTO_CREATION_ERROR_MESSAGES = Object\.freeze\((\{[\s\S]*?\})\);/,
  );
  assert.ok(messagesMatch, "missing automatic creation error messages");
  const messages = Function(`"use strict"; return (${messagesMatch[1]});`)();
  const body = functionBody(source, "function autoCreationErrorMessage");
  return Function(
    "AUTO_CREATION_ERROR_MESSAGES",
    `"use strict"; return function (value) ${body}`,
  )(messages);
}

test("account detail exposes automatic alias creation with persistent credential handling", async () => {
  const source = await readFile(viewPath, "utf8");

  assert.match(source, /提交生成任务/);
  assert.match(source, /本次目标数量/);
  assert.match(source, /resumeAutoCreationAfterAuth/);
  assert.match(source, /autoCreation\.plannedTimes\?\.length/);
  assert.match(source, /autoCreation\.plannedAt/);
  assert.doesNotMatch(source, /getAliasAutoCreationKeys/);
  assert.doesNotMatch(source, /clearAliasAutoCreationKeys/);
  assert.doesNotMatch(source, /pendingAutoKeys|batchSecrets|OneTimeSecret/);

  assert.match(source, /copyAliasCredentials\(row, ALIAS_EXPORT_OTP\)/);
  assert.match(source, /copyAliasCredentials\(row, ALIAS_EXPORT_IMAP\)/);
  assert.match(
    functionBody(source, "async function rotateKey"),
    /旧 API Key、取码链接、IMAP 密码、refresh token 和访问令牌会同时失效/,
  );
  assert.match(
    functionBody(source, "async function rotateKey"),
    /邮件消费状态和 IMAP 已读状态保持不变/,
  );
  assert.match(
    functionBody(source, "async function rotateKey"),
    /alias\.credentialMode/,
  );

  const formatAutoCreationError = autoCreationErrorFormatter(source);
  assert.equal(
    formatAutoCreationError("APPLE_SESSION_EXPIRED"),
    "Apple 登录已过期，请点击“同步隐私邮箱”并重新登录后重试",
  );
  assert.equal(
    formatAutoCreationError("APPLE_RATE_LIMITED"),
    "Apple 请求过于频繁，自动创建已进入冷却，冷却后会继续执行",
  );
  assert.equal(
    formatAutoCreationError(" unknown upstream detail "),
    " unknown upstream detail ",
  );
});

test("account detail hides alias credential fields while retaining export actions", async () => {
  const source = await readFile(viewPath, "utf8");
  const template = source.slice(
    source.indexOf("<template>"),
    source.indexOf("<script setup>"),
  );
  const columnsMatch = source.match(
    /const aliasColumns = Object\.freeze\(\[([\s\S]*?)\]\);/,
  );
  assert.ok(columnsMatch, "missing account alias columns");

  for (const field of ["apiKey", "imapPassword", "clientId", "refreshToken"]) {
    assert.doesNotMatch(columnsMatch[1], new RegExp(`key: "${field}"`));
    assert.doesNotMatch(template, new RegExp(`column\.key === '${field}'`));
  }
  for (const label of ["API Key", "IMAP 密码", "client ID", "刷新令牌"]) {
    assert.doesNotMatch(template, new RegExp(`<dt>${label}</dt>`));
  }

  assert.match(template, /copyAliasCredentials\(row, ALIAS_EXPORT_OTP\)/);
  assert.match(template, /copyAliasCredentials\(row, ALIAS_EXPORT_IMAP\)/);
  assert.match(template, /copyAliasCredentials\(alias, ALIAS_EXPORT_OTP\)/);
  assert.match(template, /copyAliasCredentials\(alias, ALIAS_EXPORT_IMAP\)/);
});

test("account detail supports selecting aliases and exporting checked OTP links", async () => {
  const source = await readFile(viewPath, "utf8");
  const template = source.slice(
    source.indexOf("<template>"),
    source.indexOf("<script setup>"),
  );

  assert.match(source, /key: "selection"/);
  assert.match(template, /allSelectableAliasesSelected/);
  assert.match(template, /someSelectableAliasesSelected/);
  assert.match(template, /!isAliasBatchSelectable\(row\)/);
  assert.match(template, /!isAliasBatchSelectable\(alias\)/);
  assert.match(template, /setAliasSelected\(row, \$event\)/);
  assert.match(template, /setAliasSelected\(alias, \$event\)/);
  assert.match(template, /导出选中取码/);
  assert.match(source, /const selectableAliases = computed/);
  assert.match(source, /const selectedExportableAliases = computed/);
  assert.match(
    functionBody(source, "function setAliasSelected"),
    /if \(!isAliasBatchSelectable\(alias\)\) return/,
  );
  assert.match(
    functionBody(source, "async function copySelectedAliasOTP"),
    /selectedExportableAliases\.value/,
  );
});

test("account detail batch deletes checked aliases sequentially and keeps failures selected", async () => {
  const source = await readFile(viewPath, "utf8");
  const template = source.slice(
    source.indexOf("<template>"),
    source.indexOf("<script setup>"),
  );
  const remove = functionBody(source, "async function removeSelectedAliases");

  assert.match(template, /删除选中/);
  assert.match(template, /selectedAliasDeleteLoading/);
  assert.match(template, /永久删除选中的 \$\{selectedAliases\.length\} 个隐私邮箱/);
  assert.match(remove, /const items = \[\.\.\.selectedAliases\.value\]/);
  assert.ok(
    remove.indexOf("detailMutationPending()") <
      remove.indexOf("aliasBatchDeleteLock.acquire()"),
    "other mutations must be rejected before the batch lock is acquired",
  );
  assert.ok(
    remove.indexOf("ElMessageBox.confirm") <
      remove.indexOf("deleteAliasesSequentially"),
    "confirmation must happen before the first delete request",
  );
  assert.match(remove, /await deleteAlias\(alias\.id/);
  assert.match(remove, /new Set\(result\.deleted\.map/);
  assert.match(remove, /!deletedIds\.has\(alias\.id\)/);
  assert.match(remove, /reconcileAliasSelection\(\)/);
  assert.match(
    remove,
    /result\.failed\.find\(\(\{ error \}\) => isSessionInvalid\(error\)\)/,
  );
  assert.match(remove, /未完成并保持选中/);
  assert.match(remove, /result\.stopError \|\| result\.failed\[0\]\?\.error/);
});

test("batch deletion freezes every account and alias mutation path", async () => {
  const source = await readFile(viewPath, "utf8");
  const template = source.slice(
    source.indexOf("<template>"),
    source.indexOf("<script setup>"),
  );

  for (const signature of [
    "async function syncNow",
    "async function submitAppleLogin",
    "async function submitAppleVerification",
    "async function toggleAutoCreation",
    "async function performSetAutoCreation",
    "function syncAliasesFromApple",
    "async function performAliasesSync",
    "async function disconnectAppleSession",
    "async function addAlias",
    "async function generateRandomAliases",
    "async function rotateKey",
    "async function toggleAlias",
    "async function removeAlias",
    "async function removeAccount",
    "function editAccount",
  ]) {
    assert.match(
      functionBody(source, signature),
      /aliasBatchDeleteLock\.hasAny\(\)/,
      `${signature} must refuse to overlap a batch delete`,
    );
  }

  assert.match(template, /:disabled="createLoading \|\| selectedAliasDeleteLoading"/);
  assert.match(template, /:disabled="selectedAliasDeleteLoading"/);
  assert.match(
    functionBody(source, "function detailMutationPending"),
    /aliasBatchDeleteLock\.hasAny\(\)/,
  );
  const loadDetailStart = source.indexOf("async function loadDetail");
  const loadDetailEnd = source.indexOf("const liveRefresh", loadDetailStart);
  assert.ok(loadDetailStart >= 0 && loadDetailEnd > loadDetailStart);
  const loadDetail = source.slice(loadDetailStart, loadDetailEnd);
  assert.ok(
    loadDetail.indexOf("detailMutationPending()") <
      loadDetail.indexOf("getAccount("),
    "silent refresh must be blocked before requesting stale detail data",
  );
});

test("account detail exposes the custom random mailbox generator separately", async () => {
  const source = await readFile(viewPath, "utf8");
  const generate = functionBody(source, "async function generateRandomAliases");

  assert.match(source, /自动生成随机邮箱/);
  assert.match(source, /v-model="randomAliasCount"/);
  assert.match(source, /createRandomAliases\(/);
  assert.match(source, /8–12 位随机英文数字/);
  assert.match(source, /isCustomMailbox/);
  assert.match(source, /单次最多 1000 个/);
  assert.match(
    source,
    /:disabled="randomAliasLoading \|\| syncLoading \|\| syncActive \|\| selectedAliasDeleteLoading \|\| !account\.enabled \|\| !account\.emailSuffix"/,
  );
  assert.match(generate, /if \(!account\.value\.enabled\)/);
  assert.match(generate, /主号已停用，不能生成随机邮箱/);
});

test("custom account deletion identifies the mailbox by its suffix", async () => {
  const source = await readFile(viewPath, "utf8");
  const remove = functionBody(source, "async function removeAccount");

  assert.match(remove, /isCustomMailbox\.value/);
  assert.match(remove, /`@\$\{account\.value\.emailSuffix\}`/);
  assert.match(remove, /: account\.value\.email/);
  assert.match(remove, /确定删除主号 \$\{accountIdentity\}/);
});

test("directory-confirmation aliases remain visibly gated without a key-claim queue", async () => {
  const source = await readFile(viewPath, "utf8");
  const confirmationBody = functionBody(
    source,
    "function isAliasConfirmationPending",
  );
  const isAliasConfirmationPending = Function(
    `"use strict"; return function (item) ${confirmationBody}`,
  )();

  assert.equal(
    isAliasConfirmationPending({
      enabled: false,
      lastSyncError: "APPLE_ALIAS_CONFIRMATION_PENDING",
    }),
    true,
  );
  assert.equal(
    isAliasConfirmationPending({
      enabled: true,
      lastSyncError: "APPLE_ALIAS_CONFIRMATION_PENDING",
    }),
    false,
  );
  for (const signature of [
    "async function rotateKey",
    "async function copyAliasCredentials",
    "async function toggleAlias",
    "async function removeAlias",
  ]) {
    assert.match(
      functionBody(source, signature),
      /isAliasConfirmationPending\(alias\)/,
      `${signature} must reject a directory-confirmation alias`,
    );
  }
});

test("alias deletion is presented as an irreversible iCloud operation", async () => {
  const source = await readFile(viewPath, "utf8");
  const remove = functionBody(source, "async function removeAlias");

  assert.match(source, /从 iCloud 永久删除隐私邮箱/);
  assert.match(remove, /将从 iCloud 永久删除/);
  assert.match(remove, /且无法恢复/);
  assert.match(remove, /await deleteAlias\(alias\.id/);
  assert.match(remove, /aliases\.value = aliases\.value\.filter/);
  assert.match(remove, /isAppleSessionInvalid\(error\)/);
  assert.match(remove, /openAppleLogin\(\{ error \}\)/);
  assert.match(remove, /本地记录已保留/);
});
