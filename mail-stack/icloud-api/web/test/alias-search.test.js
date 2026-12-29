import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  aliasMatchesSearch,
  filterAliasesBySearch,
  normalizeAliasSearchQuery,
} from "../src/utils/aliasSearch.js";

const viewPath = new URL("../src/views/AccountDetailView.vue", import.meta.url);

test("alias search normalizes whitespace and matches address or label", () => {
  const aliases = [
    { id: 1, address: "Alpha123@Example.com", label: "登录验证码" },
    { id: 2, address: "beta456@example.com", label: "Payment" },
    { id: 3, address: "gamma789@example.com", label: "" },
  ];

  assert.equal(normalizeAliasSearchQuery("  ALPHA123  "), "alpha123");
  assert.equal(aliasMatchesSearch(aliases[0], "example.COM"), true);
  assert.deepEqual(filterAliasesBySearch(aliases, " alpha123 "), [aliases[0]]);
  assert.deepEqual(filterAliasesBySearch(aliases, "PAY"), [aliases[1]]);
  assert.deepEqual(filterAliasesBySearch(aliases, "验证码"), [aliases[0]]);
  assert.deepEqual(filterAliasesBySearch(aliases, "missing"), []);
  assert.equal(filterAliasesBySearch(aliases, ""), aliases);
  assert.deepEqual(filterAliasesBySearch(null, "anything"), []);
});

test("account detail search filters both layouts and scopes batch selection", async () => {
  const source = await readFile(viewPath, "utf8");

  assert.match(source, /aria-label="搜索当前主号的隐私邮箱"/);
  assert.match(source, /placeholder="搜索邮箱地址或用途备注"/);
  assert.match(source, /groupAliasesByCreatedDate\(filteredAliases\.value\)/);
  assert.match(source, /:data="group\.aliases"/);
  assert.match(source, /v-for="alias in group\.aliases"/);
  assert.match(source, /没有匹配的隐私邮箱/);
  assert.match(
    source,
    /const selectableAliases = computed\(\(\) =>\s*filteredAliases\.value\.filter\(isAliasBatchSelectable\)/,
  );
  assert.match(
    source,
    /watch\(\s*aliasSearchQuery,[\s\S]*?clearAliasSelection\(\)/,
  );
  assert.match(source, /全选搜索结果/);
});
