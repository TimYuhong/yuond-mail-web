import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { motion } from 'motion/react';
import { ArrowUpRight, Server } from 'lucide-react';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import { useIntentPreloader } from '@/lib/routePreload';
import { Skeleton } from '@/components/ui/skeleton';
import { Button } from '@/components/ui/button';
import { StatusDot, type StatusDotTone } from './MailBadges';
import { InlineCopyButton } from './InlineCopyButton';
import { AccountMark } from './AccountMark';
import { useAccountTransition } from './accountTransition';
import { useAccountLight } from './useAccountLight';
import './account-list.css';

// One intent timer per list. Reuse the same preload and motion behavior on both routes.
export function useAccountCards() {
  const { pathname, search } = useLocation();
  const reduce = usePrefersReducedMotion();
  const listMounted = useRef(false);
  const intentPreload = useIntentPreloader();
  useEffect(() => {
    listMounted.current = true;
  }, []);

  return useMemo(() => ({
    reduce, listMounted, detailPreload: intentPreload.bind('accountDetail'), relayPreload: intentPreload.bind('relay'),
    listState: { accountsSearch: search, fromForwarding: pathname === '/forwarding' },
  }), [reduce, intentPreload, search, pathname]);
}

// Same grid and breakpoints as the real cards. Short reads skip the pulse.
export function AccountCardSkeletons({ label }: { label: string }) {
  return (
    <div className="account-list-grid account-skeletons" role="status">
      <span className="sr-only">{label}</span>
      {[0, 1, 2].map(index => (
        <div key={index} className="account-list-card" aria-hidden="true">
          <header className="flex items-center gap-2.5">
            <Skeleton className="size-10 shrink-0 rounded-lg" />
            <div className="flex-1 space-y-2">
              <Skeleton className="h-3 w-3/5" />
              <Skeleton className="h-2 w-4/5" />
            </div>
          </header>
          <div className="account-list-metrics"><Skeleton className="my-1.5 h-2.5 w-2/3" /></div>
          <footer className="flex items-center justify-between">
            <Skeleton className="h-3 w-14" />
            <Skeleton className="h-8 w-20" />
          </footer>
        </div>
      ))}
    </div>
  );
}

type Props = ReturnType<typeof useAccountCards> & {
  id: number;
  name: string;
  secondary?: string;
  custom?: boolean;
  status?: string;
  label: string;
  tone: StatusDotTone;
  children: ReactNode;
  relay?: { label: string; description: string; onClick: () => void };
  actions?: ReactNode;
};

export function AccountCard({
  id, name, secondary, custom = false, status, listState, label, tone, children,
  relay, actions, reduce, listMounted, detailPreload, relayPreload,
}: Props) {
  // Only cards inserted after the initial list animate in. Avoid a second render of the whole grid.
  const [enableEnter] = useState(() => listMounted.current);
  const { handlers, light } = useAccountLight();
  const nameId = `account-card-name-${id}`;
  // Custom accounts use the domain as their canonical identity. Put the
  // human-readable name first for both kinds, but keep the domain for links,
  // artwork and the shared transition to details.
  const showRemarkFirst = custom && name.startsWith('@') && !!secondary;
  const title = showRemarkFirst ? secondary : name;
  const subtitle = showRemarkFirst ? name : secondary;
  const identity = custom ? name.replace(/^@/, '') : (secondary || name);
  const canCopy = custom ? name.startsWith('@') : identity.includes('@');
  const copyLabel = custom ? '复制域名' : '复制主号邮箱';
  const transition = useAccountTransition(id, 'list');
  const link = {
    to: `/accounts/${id}`,
    state: listState,
    onClick: transition.capture,
    ...detailPreload,
  };

  return (
    <motion.article
      className="account-list-card account-surface console-lift"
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
              <StatusDot
                pill={status !== 'ok'}
                className="account-list-status"
                tone={tone}
                label={status === 'ok' ? (
                  <>
                    <span className="account-list-health">{label}</span>
                    <span className="account-list-health-short" title={label}>正常</span>
                  </>
                ) : label}
              />
              <Link
                id={nameId}
                {...link}
                className="account-list-name"
                title={title}
              >
                <span className="account-list-caption" data-account-name={showRemarkFirst ? undefined : ''}>{title}</span>
              </Link>
              {(subtitle || canCopy) && (
                <div className="account-list-sub">
                  {subtitle && (
                    <Link {...link} tabIndex={-1} title={subtitle} data-account-name={showRemarkFirst ? '' : undefined}>
                      <bdi>{subtitle}</bdi>
                    </Link>
                  )}
                  {canCopy && <InlineCopyButton value={identity} variant="ghost" className="account-identity-copy"
                    label={copyLabel + ' ' + identity} title={copyLabel} text={subtitle ? undefined : copyLabel} />}
                </div>
              )}
            </div>
          </div>
        </div>
      </header>
      <div className="account-list-content">{children}</div>
      <footer className="account-list-card-foot">
        <Button asChild size="sm" variant="ghost" className="account-list-detail-link">
          <Link {...link} aria-label={`进入 ${name} 详情`}>
            详情
            <ArrowUpRight size={13} strokeWidth={1.8} aria-hidden="true" />
          </Link>
        </Button>
        <div className="account-list-foot-actions">
          {relay && (
            <Button type="button" size="sm" variant="outline" className="account-list-relay-btn"
              {...relayPreload} aria-label={relay.description} onClick={relay.onClick}>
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
