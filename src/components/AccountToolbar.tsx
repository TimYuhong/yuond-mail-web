import { useMemo } from 'react';
import { CircleAlert, Cloud, Globe, Layers, Mail } from 'lucide-react';
import { ConsoleStats } from './ConsoleStats';
import { StatusDot } from './MailBadges';
import { StatValue } from './StatValue';
import { ConsoleSearch } from './ConsoleSearch';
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
    let custom = 0;
    let hasError = false;

    for (const row of rows) {
      if (row.status === 'ok') ok += 1;
      else if (row.status === 'disabled') disabled += 1;
      else if (row.status === 'pending' || row.status === 'unknown') {
        if (!row.attention) unconfirmed += 1;
      }

      if (row.attention) attention += 1;
      if (row.status === 'error') hasError = true;
      if (row.custom) custom += 1;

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
      custom,
      hasError,
    };
  }, [rows]);

  // While domains load, keep the summary stable and avoid reporting a false zero.
  const pendingHealth = checking && summary.unconfirmed > 0;
  const showUnconfirmed = !pendingHealth && summary.unconfirmed > 0;
  const pendingAttention = pendingHealth && !summary.attention;

  return (
    <section className="acct-tb-controls acct-tb" aria-label="主号概览与筛选" aria-busy={pendingHealth || undefined}
      data-attention={summary.hasError ? 'err' : summary.attention ? 'warn' : 'muted'}>
      <ConsoleStats<AccountFilter>
        label="按主号类型或状态筛选"
        controls="account-results"
        value={filter}
        unit=" 个"
        onChange={onFilterChange}
        onReselect={value => { if (value === 'attention') onFilterChange('all'); }}
        options={[
          { value: 'all', label: '全部', Icon: Layers, count: summary.total },
          { value: 'custom', label: '自建域名', Icon: Globe, count: summary.custom },
          { value: 'icloud', label: 'iCloud', Icon: Cloud, count: summary.total - summary.custom },
          { value: 'attention', label: '需关注', Icon: CircleAlert,
            count: pendingAttention ? '—' : summary.attention,
            name: pendingAttention ? '需关注，正在检查' : undefined },
        ]}
      />
      <ConsoleSearch className="acct-tb-search" type="search" label="搜索主号、域名或邮箱"
        placeholder="搜索主号、域名或邮箱" value={query} onChange={onQueryChange} onClear={() => onQueryChange('')} />
      <div className="acct-tb-summary" role="group" aria-label="主号概览统计">
        <span title={summary.emailTotal === null ? '部分主号邮箱数暂不可用' : undefined}>
          <Mail size={14} strokeWidth={1.7} aria-hidden="true" />
          邮箱总数 <StatValue value={summary.emailTotal ?? '—'} />
        </span>
        <span>
          <StatusDot tone={pendingHealth ? 'muted' : 'ok'} label="正常" />
          <StatValue value={pendingHealth ? '—' : summary.ok} />
        </span>
        <span>
          <StatusDot label="停用" />
          <StatValue value={summary.disabled} />
        </span>
        {showUnconfirmed && (
          <span title="部分主号状态待确认">
            <StatusDot tone="warn" label="待确认" />
            <StatValue value={summary.unconfirmed} />
          </span>
        )}
      </div>
    </section>
  );
}
