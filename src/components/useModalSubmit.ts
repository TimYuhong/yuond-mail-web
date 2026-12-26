import { useLayoutEffect, useRef, useState } from 'react';

export function useModalSubmit(open: boolean, target: string | number | undefined, onOpenChange: (open: boolean) => void) {
  const active = useRef<symbol | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useLayoutEffect(() => {
    setSubmitting(false);
    return () => { active.current = null; };
  }, [open, target]);

  function handleOpenChange(next: boolean) {
    if (!next && active.current) return;
    onOpenChange(next);
  }

  function begin() {
    if (!open || active.current) return;
    const token = Symbol();
    active.current = token;
    setSubmitting(true);
    return {
      current: () => active.current === token,
      finish() {
        if (active.current !== token) return;
        active.current = null;
        setSubmitting(false);
      },
    };
  }

  return { submitting, begin, handleOpenChange };
}
