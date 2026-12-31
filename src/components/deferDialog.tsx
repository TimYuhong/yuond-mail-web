import { memo, useState, type ComponentType } from 'react';

// Keep the dialog through Radix's exit and focus restoration, including in
// reduced motion. A closed dialog should own no form state or listeners.
export function deferDialog<P extends { open: boolean }>(
  Content: ComponentType<P & { onExited: () => void }>,
) {
  return memo(function DeferredDialog(props: P) {
    const [mounted, setMounted] = useState(props.open);
    if (props.open && !mounted) setMounted(true);
    if (!props.open && !mounted) return null;
    return <Content {...props} onExited={() => setMounted(false)} />;
  }, (before, after) => !before.open && !after.open);
}
