import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { motion } from 'motion/react';
import { ArrowUpRight, Server } from 'lucide-react';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import { useIntentPreloader } from '@/lib/routePreload';
import { Button } from '@/components/ui/button';
import { StatusDot, type StatusDotTone } from './MailBadges';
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
  const listMounted = useRef(false);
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
    listMounted.current = true;
  }, []);

  return useMemo(() => ({
    reduce, listMounted, detailPreload,
    listState: { accountsSearch: search, fromForwarding: pathname === '/forwarding' },
  }), [reduce, detailPreload, search, pathname]);
}

type Props = ReturnType<typeof useAccountCards> & {
  id: number;
  name: string;
  secondary?: string;
  server?: string;
  custom?: boolean;
  status?: string;
  label: string;
  tone: StatusDotTone;
  children: ReactNode;
  relay?: { label: string; description: string; onClick: () => void };
  actions?: ReactNode;
};

export function AccountCard({
  id, name, secondary, server, custom = false, status, listState, label, tone, children,
  relay, actions, reduce, listMounted, detailPreload,
}: Props) {
  // Only cards inserted after the initial list animate in. Avoid a second render of the whole grid.
  const [enableEnter] = useState(() => listMounted.current);
  const { handlers, light } = useAccountLight();
  const nameId = `account-card-name-${id}`;
  const info = [secondary, server].filter(Boolean).join(' · ') || `主号 #${id}`;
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
            <div className="account-list-heading">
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
              <StatusDot pill className="account-list-status" tone={tone} label={label} />
            </div>
            <p className="account-list-sub" title={info}>
              {secondary && <bdi>{secondary}</bdi>}
              {server && <span><bdi dir="ltr">{server}</bdi></span>}
              {!secondary && !server && info}
            </p>
          </div>
        </div>
      </header>
      <div className="account-list-content">{children}</div>
      <footer className="account-list-card-foot">
        <Button asChild size="sm" variant="ghost" className="account-list-detail-link">
          <Link {...link} aria-label={`进入 ${name} 详情`}>
            进入详情
            <ArrowUpRight size={13} strokeWidth={1.8} aria-hidden="true" />
          </Link>
        </Button>
        <div className="account-list-foot-actions">
          {relay && (
            <Button type="button" size="sm" variant="outline" className="account-list-relay-btn"
              aria-label={relay.description} onClick={relay.onClick}>
              <Server size={14} strokeWidth={1.7} aria-hidden="true" />
              {relay.label}
            </Button>
          )}
          {actions}
        </div>
      </footer>
    </motion.article>
  );
}
