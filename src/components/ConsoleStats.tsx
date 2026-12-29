import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { ConsoleFilter } from './ConsoleFilter';
import { StatValue } from './StatValue';

type Metric<T extends string> = {
  value: T;
  label: string;
  count: number | string;
  Icon: LucideIcon;
};

export function ConsoleStats<T extends string>({ label, controls, options, value, onChange, artwork }: {
  label: string;
  controls: string;
  options: readonly Metric<T>[];
  value: T;
  onChange: (value: T) => void;
  artwork?: ReactNode;
}) {
  return (
    <div className="console-stat-summary op-card">
      <ConsoleFilter<T> label={label} controls={controls} className="console-stat-tabs"
        value={value} onChange={onChange}
        options={options.map(({ value, label, count, Icon }) => ({
          value, name: `${label} ${count} 项`,
          label: (
            <>
              <span className="inline-flex items-center gap-1.5">
                <Icon data-filter={value} className="hidden size-4 @md:inline" strokeWidth={1.7} aria-hidden="true" />
                {label}
              </span>
              <StatValue value={count} />
            </>
          ),
        }))} />
      {artwork}
    </div>
  );
}
