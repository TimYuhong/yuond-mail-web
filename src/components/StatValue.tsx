import { memo, useLayoutEffect, useRef } from 'react';
import './account-toolbar.css';

// Remounts only when this metric's value actually changes, so CSS can replay a short enter.
export const StatValue = memo(function StatValue({ value }: { value: number | string }) {
  const element = useRef<HTMLSpanElement>(null);
  const previous = useRef(value);
  useLayoutEffect(() => {
    if (!Object.is(previous.current, value)) element.current?.classList.add('is-updated');
    previous.current = value;
  }, [value]);

  return <span ref={element} key={value} className="acct-tb-stat-value">{value}</span>;
});
