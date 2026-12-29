export const ALIAS_DATE_TIME_ZONE = "Asia/Shanghai";
export const UNKNOWN_ALIAS_DATE_KEY = "unknown";

function dateParts(value, timeZone = ALIAS_DATE_TIME_ZONE) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;

  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(
    parts
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );
  if (!values.year || !values.month || !values.day) return null;
  return `${values.year}-${values.month}-${values.day}`;
}

export function aliasCreatedDateKey(
  alias,
  { timeZone = ALIAS_DATE_TIME_ZONE } = {},
) {
  return dateParts(alias?.createdAt, timeZone) || UNKNOWN_ALIAS_DATE_KEY;
}

export function aliasDateDirectoryLabel(key) {
  if (key === UNKNOWN_ALIAS_DATE_KEY) return "历史账号（无创建日期）";
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ""));
  if (!match) return "历史账号（无创建日期）";
  return `${match[1]}年${match[2]}月${match[3]}日`;
}

export function groupAliasesByCreatedDate(
  aliases,
  { timeZone = ALIAS_DATE_TIME_ZONE } = {},
) {
  const groupsByKey = new Map();
  for (const alias of Array.isArray(aliases) ? aliases : []) {
    const key = aliasCreatedDateKey(alias, { timeZone });
    let group = groupsByKey.get(key);
    if (!group) {
      group = {
        key,
        label: aliasDateDirectoryLabel(key),
        aliases: [],
      };
      groupsByKey.set(key, group);
    }
    group.aliases.push(alias);
  }

  return [...groupsByKey.values()]
    .map((group) => ({
      ...group,
      aliases: [...group.aliases].sort((left, right) => {
        const leftTime = Date.parse(left?.createdAt || "");
        const rightTime = Date.parse(right?.createdAt || "");
        const timeOrder =
          (Number.isFinite(rightTime) ? rightTime : 0) -
          (Number.isFinite(leftTime) ? leftTime : 0);
        return (
          timeOrder ||
          String(left?.address || "").localeCompare(String(right?.address || "")) ||
          Number(left?.id || 0) - Number(right?.id || 0)
        );
      }),
    }))
    .sort((left, right) => {
      if (left.key === UNKNOWN_ALIAS_DATE_KEY) return 1;
      if (right.key === UNKNOWN_ALIAS_DATE_KEY) return -1;
      return right.key.localeCompare(left.key);
    });
}
