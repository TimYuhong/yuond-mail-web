import { useLayoutEffect, useRef, useState } from 'react';
import './account-toolbar.css';

// Remounts only when this metric's value actually changes, so CSS can replay a short enter.
export function StatValue({ value }: { value: number | string }) {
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
