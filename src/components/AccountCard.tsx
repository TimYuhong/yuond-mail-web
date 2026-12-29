import { useEffect, useMemo, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { motion } from 'motion/react';
import { ArrowUpRight } from 'lucide-react';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import { useIntentPreloader } from '@/lib/routePreload';
import { AccountMark } from './AccountMark';
import { useAccountTransition } from './accountTransition';
import { useAccountLight } from './useAccountLight';
import './account-list.css';

interface DetailPreloadHandlers {
  onPointerEnter: (event: ReactPointerEvent<HTMLAnchorElement>) => void;
  onPointerLeave: () => void;
  onPointerCancel: () => void;
  onPointerDown: (event: ReactPointerEvent<HTMLAnchorElement>) => void;
  onFocus: () => void;
}

// One intent timer per list. Reuse the same preload and motion behavior on both routes.
export function useAccountCards() {
  const { pathname, search } = useLocation();
  const reduce = usePrefersReducedMotion();
  const [ready, setReady] = useState(false);
  const intentPreload = useIntentPreloader();
  const detailPreload = useMemo<DetailPreloadHandlers>(
    () => ({
      onPointerEnter: (event) => intentPreload.onHoverStart('accountDetail', event),
      onPointerLeave: intentPreload.cancel,
      onPointerCancel: intentPreload.cancel,
      onPointerDown: (event) => intentPreload.onPress('accountDetail', event),
      onFocus: () => intentPreload.onFocus('accountDetail'),
    }),
    [intentPreload]
  );

  useEffect(() => {
    setReady(true);
  }, []);

  return { reduce, enableEnter: ready, detailPreload, listState: { accountsSearch: search, fromForwarding: pathname === '/forwarding' } };
}

type Props = ReturnType<typeof useAccountCards> & {
  id: number;
  name: string;
  secondary: string;
  custom?: boolean;
  status?: string;
  badge: ReactNode;
  children: ReactNode;
  extraLink?: ReactNode;
  actions: ReactNode;
};

export function AccountCard({
  id, name, secondary, custom = false, status, listState, badge, children,
  extraLink, actions, reduce, enableEnter, detailPreload,
}: Props) {
  const { handlers, light } = useAccountLight();
  const nameId = `account-card-name-${id}`;
  const transition = useAccountTransition(id, 'list');
  const link = {
    to: `/accounts/${id}`,
    state: listState,
    onClick: transition.capture,
    ...detailPreload,
  };

  return (
    <motion.article
      className="account-list-card account-surface"
      data-status={status}
      aria-labelledby={nameId}
      {...handlers}
      layout={reduce ? false : 'position'}
      initial={reduce || !enableEnter ? false : { opacity: 0, y: 3 }}
      animate={{ opacity: 1, y: 0 }}
      transition={
        reduce
          ? { duration: 0 }
          : {
              duration: 0.2,
              ease: [0.22, 1, 0.36, 1],
              opacity: { duration: 0.15, ease: 'easeOut' },
            }
      }
    >
      {!reduce && light}
      <header className="account-list-card-head">
        <div ref={transition.ref} className="account-list-card-id">
          <span className="account-list-icon" aria-hidden="true">
            <AccountMark name={name} custom={custom} />
          </span>
          <div className="account-list-card-title">
            <div className="account-list-name-row">
              <Link
                id={nameId}
                data-account-name=""
                {...link}
                className="account-list-name"
                title={name}
              >
                {name}
              </Link>
              <span className="account-list-type-tag">
                {custom ? '自建域名' : 'iCloud'}
              </span>
            </div>
            <p className="account-list-sub" title={secondary}>
              {secondary}
            </p>
          </div>
        </div>

        {badge}
      </header>
      {children}
      <footer className="account-list-card-foot">
        <div className="account-list-foot-left">
          <Link
            {...link}
            className="account-list-detail-link"
            aria-label={`进入 ${name} 详情`}
          >
            进入详情
            <ArrowUpRight size={13} strokeWidth={1.8} aria-hidden="true" />
          </Link>
          {extraLink}
        </div>
        <div className="account-list-foot-actions">{actions}</div>
      </footer>
    </motion.article>
  );
}
