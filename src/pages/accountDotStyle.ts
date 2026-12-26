import type { CSSProperties } from 'react';

const GOLDEN_ANGLE = 137.507764;

export function accountDotStyle(accountId: number): CSSProperties {
  const hue = (120 + accountId * GOLDEN_ANGLE) % 360;
  return {
    '--account-dot': `color-mix(in oklab, oklch(69% 0.115 ${hue}) 86%, var(--op-text-1))`,
  } as CSSProperties;
}
