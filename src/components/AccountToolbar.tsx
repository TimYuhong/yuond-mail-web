import { useMemo } from 'react';
import { StatValue } from './StatValue';
import { ConsoleSearch } from './ConsoleSearch';
import { ConsoleFilter } from '@/components/ConsoleFilter';
import type { AccountFilter, AccountRowModel } from '@/lib/accountHealth';
import './account-toolbar.css';

type Props = {
  rows: AccountRowModel[];
  filter: AccountFilter;
  onFilterChange: (f: AccountFilter) => void;
  query: string;
  onQueryChange: (s: string) => void;
};

const FILTER_OPTIONS: ReadonlyArray<{ value: AccountFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'custom', label: '自建域名' },
  { value: 'icloud', label: 'iCloud' },
  { value: 'attention', label: '需关注' },
];

export function AccountToolbar({
  rows,
  filter,
  onFilterChange,
  query,
  onQueryChange,
}: Props) {
  const summary = useMemo(() => {
    let emailTotal = 0;
    let emailsIncomplete = false;
    let ok = 0;
    let attention = 0;
    let disabled = 0;
    let unconfirmed = 0;
    let hasError = false;

    for (const row of rows) {
      if (row.status === 'ok') ok += 1;
      else if (row.status === 'disabled') disabled += 1;
      else if (row.status === 'pending' || row.status === 'unknown') {
        if (!row.attention) unconfirmed += 1;
      }

      if (row.attention) attention += 1;
      if (row.status === 'error') hasError = true;

      if (typeof row.count === 'number' && Number.isFinite(row.count) && row.count >= 0) {
        emailTotal += row.count;
      } else {
        emailsIncomplete = true;
      }
    }

    return {
      total: rows.length,
      emailTotal: emailsIncomplete ? null : emailTotal,
      ok,
      attention,
      disabled,
      unconfirmed,
      hasError,
    };
  }, [rows]);

  const statCount = 5 + (summary.unconfirmed > 0 ? 1 : 0);

  return (
    <section className="acct-tb" aria-label="主号概览与筛选">
      <div
        className="acct-tb-summary"
        data-count={statCount}
        role="group"
        aria-label="主号概览统计"
      >
        <span className="acct-tb-stat">
          <span className="acct-tb-stat-head">
            <span className="acct-tb-stat-label">主号总数</span>
          </span>
          <StatValue value={summary.total} />
        </span>

        <span
          className="acct-tb-stat"
          data-incomplete={summary.emailTotal === null ? 'true' : undefined}
          title={summary.emailTotal === null ? '部分主号邮箱数暂不可用' : undefined}
        >
          <span className="acct-tb-stat-head">
            <span className="acct-tb-stat-label">邮箱总数</span>
          </span>
          <StatValue value={summary.emailTotal === null ? '—' : summary.emailTotal} />
        </span>

        <span className="acct-tb-stat" data-tone={summary.ok > 0 ? 'ok' : undefined}>
          <span className="acct-tb-stat-head">
            {summary.ok > 0 ? <span className="acct-tb-dot is-ok" aria-hidden="true" /> : null}
            <span className="acct-tb-stat-label">正常</span>
          </span>
          <StatValue value={summary.ok} />
        </span>

        <button
          type="button"
          className="acct-tb-stat is-action"
          data-tone={
            summary.attention > 0 ? (summary.hasError ? 'err' : 'warn') : undefined
          }
          disabled={summary.attention === 0}
          aria-pressed={summary.attention > 0 ? filter === 'attention' : undefined}
          aria-label={
            summary.attention > 0
              ? `需关注 ${summary.attention} 个，点击${
                  filter === 'attention' ? '取消筛选' : '筛选'
                }`
              : '需关注 0 个'
          }
          title={
            summary.attention > 0
              ? filter === 'attention'
                ? '取消需关注筛选'
                : '筛选需关注的主号'
              : undefined
          }
          onClick={() =>
            onFilterChange(filter === 'attention' ? 'all' : 'attention')
          }
        >
          <span className="acct-tb-stat-head">
            {summary.attention > 0 ? (
              <span
                className={`acct-tb-dot ${summary.hasError ? 'is-err' : 'is-warn'}`}
                aria-hidden="true"
              />
            ) : null}
            <span className="acct-tb-stat-label">需关注</span>
          </span>
          <StatValue value={summary.attention} />
        </button>

        <span className="acct-tb-stat" data-tone={summary.disabled > 0 ? 'disabled' : undefined}>
          <span className="acct-tb-stat-head">
            {summary.disabled > 0 ? (
              <span className="acct-tb-dot is-muted" aria-hidden="true" />
            ) : null}
            <span className="acct-tb-stat-label">停用</span>
          </span>
          <StatValue value={summary.disabled} />
        </span>

        {summary.unconfirmed > 0 ? (
          <span
            className="acct-tb-stat"
            data-tone="pending"
            title="部分主号状态待确认"
          >
            <span className="acct-tb-stat-head">
              <span className="acct-tb-dot is-muted" aria-hidden="true" />
              <span className="acct-tb-stat-label">待确认</span>
            </span>
            <StatValue value={summary.unconfirmed} />
          </span>
        ) : null}
      </div>

      <div className="acct-tb-controls">
        <ConsoleFilter
          value={filter}
          label="按主号类型筛选"
          className="acct-tb-segments"
          options={FILTER_OPTIONS}
          onChange={onFilterChange}
        />

        <form
          role="search"
          className="acct-tb-search"
          onSubmit={(event) => event.preventDefault()}
        >
          <ConsoleSearch type="search" label="搜索主号、域名或邮箱" placeholder="搜索主号、域名或邮箱"
            value={query} onChange={onQueryChange} onClear={() => onQueryChange('')} />
        </form>
      </div>
    </section>
  );
}
