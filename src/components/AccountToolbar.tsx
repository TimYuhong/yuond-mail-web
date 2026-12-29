import { useMemo } from 'react';
import { CircleAlert, CircleCheck, CirclePause, Clock3, Layers, Mail, type LucideIcon } from 'lucide-react';
import { StatValue } from './StatValue';
import { ConsoleSearch } from './ConsoleSearch';
import { ConsoleFilter } from '@/components/ConsoleFilter';
import type { AccountFilter, AccountRowModel } from '@/lib/accountHealth';
import './account-toolbar.css';

type Props = {
  rows: AccountRowModel[];
  checking?: boolean;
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

function Stat({ label, value, icon: Icon }: { label: string; value: number | string; icon: LucideIcon }) {
  return (
    <>
      <span className="acct-tb-stat-head">
        <Icon size={15} strokeWidth={1.8} aria-hidden="true" />
        {label}
      </span>
      <StatValue value={value} />
    </>
  );
}

export function AccountToolbar({
  rows,
  checking = false,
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

  // While domains load, keep the summary stable and avoid reporting a false zero.
  const pendingHealth = checking && summary.unconfirmed > 0;
  const showUnconfirmed = !pendingHealth && summary.unconfirmed > 0;
  const statCount = showUnconfirmed ? 6 : 5;

  return (
    <section className="acct-tb" aria-label="主号概览与筛选">
      <div
        className="acct-tb-summary"
        data-count={statCount}
        data-wide={(summary.emailTotal ?? 0) >= 10000 || summary.total >= 10000 || undefined}
        role="group"
        aria-busy={pendingHealth || undefined}
        aria-label="主号概览统计"
      >
        <span className="acct-tb-stat" data-tone="primary">
          <Stat label="主号总数" value={summary.total} icon={Layers} />
        </span>
        <span className="acct-tb-stat" data-tone="mail" data-incomplete={summary.emailTotal === null || undefined}
          title={summary.emailTotal === null ? '部分主号邮箱数暂不可用' : undefined}>
          <Stat label="邮箱总数" value={summary.emailTotal ?? '—'} icon={Mail} />
        </span>
        <span className="acct-tb-stat" data-tone={pendingHealth ? 'muted' : 'ok'} data-incomplete={pendingHealth || undefined}>
          <Stat label="正常" value={pendingHealth ? '—' : summary.ok} icon={CircleCheck} />
        </span>
        <button
          type="button"
          className="acct-tb-stat is-action"
          data-tone={!summary.attention ? 'muted' : summary.hasError ? 'err' : 'warn'}
          disabled={summary.attention === 0}
          aria-pressed={summary.attention > 0 ? filter === 'attention' : undefined}
          aria-label={
            summary.attention > 0
              ? `需关注 ${summary.attention} 个，点击${
                  filter === 'attention' ? '取消筛选' : '筛选'
                }`
              : pendingHealth ? '需关注，正在检查' : '需关注 0 个'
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
          <Stat label="需关注" value={pendingHealth && !summary.attention ? '—' : summary.attention} icon={CircleAlert} />
        </button>
        <span className="acct-tb-stat" data-tone="disabled">
          <Stat label="停用" value={summary.disabled} icon={CirclePause} />
        </span>
        {showUnconfirmed && (
          <span className="acct-tb-stat" data-tone="pending" title="部分主号状态待确认">
            <Stat label="待确认" value={summary.unconfirmed} icon={Clock3} />
          </span>
        )}
      </div>

      <div className="acct-tb-controls">
        <ConsoleFilter
          value={filter}
          label="按主号类型筛选"
          className="console-fill"
          options={FILTER_OPTIONS}
          onChange={onFilterChange}
        />

        <ConsoleSearch className="acct-tb-search" type="search" label="搜索主号、域名或邮箱"
          placeholder="搜索主号、域名或邮箱" value={query} onChange={onQueryChange} onClear={() => onQueryChange('')} />
      </div>
    </section>
  );
}
