import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  UNKNOWN_ALIAS_DATE_KEY,
  aliasCreatedDateKey,
  aliasDateDirectoryLabel,
  groupAliasesByCreatedDate,
} from "../src/utils/aliasDateGroups.js";

const viewPath = new URL("../src/views/AccountDetailView.vue", import.meta.url);

test("aliases are grouped into newest-first Shanghai date directories", () => {
  const aliases = [
    { id: 1, address: "old@example.com", createdAt: "2026-08-21T15:59:59Z" },
    { id: 2, address: "newer@example.com", createdAt: "2026-08-22T02:00:00Z" },
    { id: 3, address: "newest@example.com", createdAt: "2026-08-22T10:00:00Z" },
    { id: 4, address: "legacy@example.com", createdAt: null },
  ];

  assert.equal(aliasCreatedDateKey(aliases[0]), "2026-08-21");
  assert.equal(aliasCreatedDateKey(aliases[1]), "2026-08-22");
  assert.equal(aliasCreatedDateKey(aliases[3]), UNKNOWN_ALIAS_DATE_KEY);
  assert.equal(aliasDateDirectoryLabel("2026-08-22"), "2026年08月22日");

  const groups = groupAliasesByCreatedDate(aliases);
  assert.deepEqual(groups.map((group) => group.key), [
    "2026-08-22",
    "2026-08-21",
    UNKNOWN_ALIAS_DATE_KEY,
  ]);
  assert.deepEqual(groups[0].aliases.map((alias) => alias.id), [3, 2]);
  assert.deepEqual(groups[2].aliases.map((alias) => alias.id), [4]);
  assert.equal(groupAliasesByCreatedDate(null).length, 0);
});

test("account detail exposes collapsible date directories in both layouts", async () => {
  const source = await readFile(viewPath, "utf8");

  assert.match(source, /groupAliasesByCreatedDate/);
  assert.match(source, /v-model="expandedAliasGroupKeys"/);
  assert.match(source, /v-for="group in aliasDateGroups"/);
  assert.match(source, /:data="group\.aliases"/);
  assert.match(source, /v-for="alias in group\.aliases"/);
  assert.match(source, /setAliasGroupSelected/);
  assert.match(source, /全选此日期目录/);
});
