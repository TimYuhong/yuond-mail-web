import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { ConsoleFilter } from './ConsoleFilter';
import { StatValue } from './StatValue';
import './console-stats.css';

type Metric<T extends string> = {
  value: T;
  label: string;
  count: number | string;
  Icon?: LucideIcon;
  art?: ReactNode;
};

export function ConsoleStats<T extends string>({ label, controls, options, value, onChange, unit = ' 项' }: {
  label: string;
  controls: string;
  options: readonly Metric<T>[];
  value: T;
  onChange: (value: T) => void;
  unit?: string;
}) {
  return (
    <ConsoleFilter<T> label={label} controls={controls} className="console-stat-tabs console-fill"
      value={value} onChange={onChange}
      options={options.map(({ value, label, count, Icon, art }) => ({
        value, name: count === '—' ? label : `${label} ${count}${unit}`,
        label: (
          <>
            <span className="console-stat-icon" data-filter={value} aria-hidden="true">
              {Icon ? <Icon size={14} strokeWidth={1.7} /> : art}
            </span>
            {label}
            <StatValue value={count} />
          </>
        ),
      }))} />
  );
}
