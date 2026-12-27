import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Search, X } from 'lucide-react';
import { SlidingSegments } from '@/components/SlidingSegments';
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

// Remounts only when this metric's value actually changes, so CSS can replay a short enter.
function StatValue({ value }: { value: number | string }) {
  const previous = useRef(value);
  const [pulse, setPulse] = useState(0);

  useLayoutEffect(() => {
    if (Object.is(previous.current, value)) return;
    previous.current = value;
    setPulse((count) => count + 1);
  }, [value]);

  return (
    <span
      key={pulse}
      className={`acct-tb-stat-value${pulse > 0 ? ' is-updated' : ''}`}
    >
      {value}
    </span>
  );
}

export function AccountToolbar({
  rows,
  filter,
  onFilterChange,
  query,
  onQueryChange,
}: Props) {
  const filterRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const searchRef = useRef<HTMLInputElement>(null);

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

  const handleFilterKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next = index;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      next = (index + 1) % FILTER_OPTIONS.length;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      next = (index - 1 + FILTER_OPTIONS.length) % FILTER_OPTIONS.length;
    } else if (event.key === 'Home') {
      next = 0;
    } else if (event.key === 'End') {
      next = FILTER_OPTIONS.length - 1;
    } else {
      return;
    }
    event.preventDefault();
    onFilterChange(FILTER_OPTIONS[next].value);
    filterRefs.current[next]?.focus();
  };

  const clearSearch = () => {
    onQueryChange('');
    searchRef.current?.focus();
  };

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
        <SlidingSegments
          selection={filter}
          className="op-seg-tabs acct-tb-segments"
          role="radiogroup"
          aria-label="按主号类型筛选"
        >
          {FILTER_OPTIONS.map((option, index) => {
            const active = filter === option.value;
            return (
              <button
                key={option.value}
                ref={(el) => {
                  filterRefs.current[index] = el;
                }}
                type="button"
                role="radio"
                aria-checked={active}
                tabIndex={active ? 0 : -1}
                data-active={active ? 'true' : undefined}
                className="op-seg-tab"
                onClick={() => onFilterChange(option.value)}
                onKeyDown={(event) => handleFilterKeyDown(event, index)}
              >
                {option.label}
              </button>
            );
          })}
        </SlidingSegments>

        <form
          role="search"
          className="acct-tb-search"
          onSubmit={(event) => event.preventDefault()}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || !query) return;
            event.preventDefault();
            event.stopPropagation();
            onQueryChange('');
            searchRef.current?.focus();
          }}
        >
          <Search className="acct-tb-search-icon" strokeWidth={1.7} aria-hidden="true" />
          <input
            ref={searchRef}
            type="search"
            className="acct-tb-search-input"
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            placeholder="搜索主号、域名或邮箱"
            aria-label="搜索主号、域名或邮箱"
            autoComplete="off"
            spellCheck={false}
          />
          {query ? (
            <button
              type="button"
              className="acct-tb-search-clear"
              onClick={clearSearch}
              aria-label="清空搜索"
              title="清空搜索"
            >
              <X className="size-3.5" strokeWidth={1.7} aria-hidden="true" />
            </button>
          ) : null}
        </form>
      </div>
    </section>
  );
}
