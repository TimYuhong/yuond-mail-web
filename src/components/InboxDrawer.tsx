import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  CheckCheck,
  Copy,
  Eraser,
  MailOpen,
  Paperclip,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Sheet, SheetClose, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import JellyRadio from '@/components/JellyRadio';
import { ConfirmDialog } from './ConfirmDialog';
import { StatusPill } from './MailBadges';
import { useAuth } from '../context/AuthContext';
import { api } from '../lib/api';
import { formatBytes, formatShortTime } from '../lib/format';
import type { MailDetail, MailListItem } from '../lib/types';

export function InboxDrawer() {
  const { inboxTarget, closeInbox, copyWithFeedback, mailEventTick, lastMailEvent, refreshUnread } =
    useAuth();
  const address = inboxTarget?.address || '';
  const isVaulted = Boolean(inboxTarget?.isVaulted);

  const [messages, setMessages] = useState<MailListItem[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [maxMessageId, setMaxMessageId] = useState(0);
  const [listLoaded, setListLoaded] = useState(false);
  const [listError, setListError] = useState('');
  const [loadingList, setLoadingList] = useState(false);

  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [detail, setDetail] = useState<MailDetail | null>(null);
  const [html, setHtml] = useState('');
  const [viewMode, setViewMode] = useState<'html' | 'text'>('html');
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState('');

  const [clearSnapshot, setClearSnapshot] = useState<{
    address: string;
    maxMessageId: number;
    totalCount: number;
  } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<MailListItem | null>(null);
  const reqSeq = useRef(0);
  const detailSeq = useRef(0);

  const loadMessages = useCallback(
    async (silent = false) => {
      if (!address) return;
      const seq = ++reqSeq.current;
      if (!silent) setLoadingList(true);
      try {
        const res = await api.listMessages(address);
        if (seq !== reqSeq.current) return;
        const list = Array.isArray(res.messages) ? res.messages : [];
        setMessages(list);
        setTotalCount(Number(res.total_count ?? list.length));
        setMaxMessageId(Number(res.max_message_id || 0));
        setListLoaded(true);
        setListError('');
      } catch (err) {
        if (!silent && seq === reqSeq.current) {
          const msg = err instanceof Error ? err.message : '加载邮件失败';
          setListLoaded(false);
          setTotalCount(0);
          setMaxMessageId(0);
          setListError(msg);
          toast.error(msg);
        }
      } finally {
        if (seq === reqSeq.current) setLoadingList(false);
      }
    },
    [address]
  );

  const loadDetail = useCallback(
    async (msgId: number) => {
      if (!address) return;
      const seq = ++detailSeq.current;
      setSelectedId(msgId);
      setDetail(null);
      setHtml('');
      setDetailError('');
      setLoadingDetail(true);
      try {
        const [d, h] = await Promise.all([
          api.getMessageDetail(msgId, address),
          api.getMessageHtml(msgId, address).catch(() => ''),
        ]);
        if (seq !== detailSeq.current) return;
        setDetail(d);
        setHtml(h);
        setViewMode(h ? 'html' : 'text');
        setMessages((prev) => prev.map((m) => (m.id === msgId ? { ...m, unread: false } : m)));
        refreshUnread();
      } catch (err) {
        if (seq === detailSeq.current) {
          const msg = err instanceof Error ? err.message : '读取邮件失败';
          setDetailError(msg);
          toast.error(msg);
        }
      } finally {
        if (seq === detailSeq.current) setLoadingDetail(false);
      }
    },
    [address, refreshUnread]
  );

  useEffect(() => {
    reqSeq.current += 1;
    detailSeq.current += 1;
    setMessages([]);
    setTotalCount(0);
    setMaxMessageId(0);
    setListLoaded(false);
    setListError('');
    setSelectedId(null);
    setDetail(null);
    setHtml('');
    setDetailError('');
    setClearSnapshot(null);
    setDeleteTarget(null);
    setLoadingList(false);
    setLoadingDetail(false);
    if (address) {
      loadMessages(false);
    }
  }, [address, loadMessages]);

  useEffect(() => {
    if (!address || mailEventTick === 0) return;
    const hit = lastMailEvent?.addresses?.some(
      (a) => a.trim().toLowerCase() === address.trim().toLowerCase()
    );
    if (!lastMailEvent?.addresses?.length || hit) {
      loadMessages(true);
    }
  }, [address, mailEventTick, lastMailEvent, loadMessages]);

  const handleMarkAllRead = async () => {
    if (!address) return;
    try {
      await api.markAllRead(address);
      setMessages((prev) => prev.map((m) => ({ ...m, unread: false })));
      refreshUnread();
      toast.success('已全部标为已读');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '操作失败');
    }
  };

  const handleBackToList = () => {
    detailSeq.current += 1;
    setSelectedId(null);
    setDetail(null);
    setHtml('');
    setDetailError('');
    setLoadingDetail(false);
  };

  const handleClearAll = async () => {
    const snapshot = clearSnapshot;
    if (!snapshot || snapshot.address !== address || snapshot.maxMessageId <= 0) {
      setClearSnapshot(null);
      return;
    }
    try {
      await api.clearMessages(snapshot.address, snapshot.maxMessageId);
      detailSeq.current += 1;
      setMessages([]);
      setTotalCount(0);
      setMaxMessageId(0);
      setSelectedId(null);
      setDetail(null);
      setHtml('');
      setDetailError('');
      refreshUnread();
      toast.success('已清空邮件');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '清空失败');
    } finally {
      setClearSnapshot(null);
    }
  };

  const handleDeleteMessage = async () => {
    if (!address || !deleteTarget) return;
    try {
      await api.deleteMessage(deleteTarget.id, address);
      setMessages((prev) => prev.filter((m) => m.id !== deleteTarget.id));
      setTotalCount((t) => Math.max(0, t - 1));
      if (selectedId === deleteTarget.id) {
        setSelectedId(null);
        setDetail(null);
        setHtml('');
      }
      setDeleteTarget(null);
      refreshUnread();
      toast.success('已删除邮件');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除失败');
    }
  };

  return (
    <>
      <Sheet open={Boolean(inboxTarget)} onOpenChange={(open) => !open && closeInbox()}>
        <SheetContent
          side="right"
          showCloseButton={false}
          className="flex h-full w-full flex-col gap-0 p-0 sm:max-w-[920px]"
        >
          {/* Compact icon-safe header */}
          <SheetHeader
            className="flex shrink-0 flex-row items-center justify-between gap-2 space-y-0 border-b px-4 py-3"
            style={{
              backgroundColor: 'var(--ds-surface-card)',
              borderColor: 'var(--ds-border-default)',
            }}
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <SheetTitle
                className="truncate text-sm font-medium"
                style={{ fontFamily: 'var(--ds-font-prose)' }}
              >
                {address}
              </SheetTitle>
              {isVaulted ? (
                <StatusPill tone="gold" bordered>
                  自用
                </StatusPill>
              ) : null}
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    onClick={() => copyWithFeedback(address, '邮箱地址已复制')}
                    aria-label="复制邮箱地址"
                  >
                    <Copy className="size-3.5" strokeWidth={1.7} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>复制邮箱地址</TooltipContent>
              </Tooltip>
            </div>

            <div className="flex shrink-0 items-center gap-1">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-sm"
                    onClick={handleMarkAllRead}
                    aria-label="全部已读"
                  >
                    <CheckCheck className="size-4" strokeWidth={1.7} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>全部已读</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-sm"
                    onClick={() => {
                      if (listLoaded && totalCount > 0 && maxMessageId > 0) {
                        setClearSnapshot({ address, maxMessageId, totalCount });
                      }
                    }}
                    disabled={!listLoaded || totalCount <= 0 || maxMessageId <= 0}
                    aria-label="清空邮件"
                  >
                    <Eraser className="size-4" strokeWidth={1.7} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>清空邮件</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-sm"
                    onClick={() => loadMessages(false)}
                    aria-label="刷新"
                  >
                    <RefreshCw className="size-4" strokeWidth={1.7} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>刷新</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <SheetClose asChild>
                    <Button type="button" variant="ghost" size="icon-sm" aria-label="关闭">
                      <X className="size-4" strokeWidth={1.7} />
                    </Button>
                  </SheetClose>
                </TooltipTrigger>
                <TooltipContent>关闭</TooltipContent>
              </Tooltip>
            </div>
          </SheetHeader>

          {/* Two-column reading layout on md+, stacked toggle on mobile */}
          <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[310px_minmax(0,1fr)]">
            <div
              className={`min-h-0 border-b md:border-r md:border-b-0 ${selectedId ? 'hidden md:block' : 'block'}`}
              style={{
                borderColor: 'var(--ds-border-default)',
                backgroundColor: 'var(--ds-surface-soft)',
              }}
            >
              <ScrollArea className="h-full">
                <div className="space-y-2 p-3">
                  {loadingList && messages.length === 0 ? (
                    Array.from({ length: 5 }).map((_, i) => (
                      <div key={i} className="space-y-2 rounded-[var(--ds-radius-control)] border p-3">
                        <Skeleton className="h-4 w-4/5" />
                        <Skeleton className="h-3 w-3/5" />
                      </div>
                    ))
                  ) : messages.length === 0 ? (
                    <div
                      className="flex flex-col items-center justify-center gap-2 py-20 text-center text-xs"
                      style={{ color: 'var(--ds-text-muted)' }}
                    >
                      <MailOpen className="size-8 opacity-40" strokeWidth={1.7} />
                      {listError ? (
                        <p role="alert" style={{ color: 'var(--ds-status-danger-text)' }}>
                          {listError}
                        </p>
                      ) : (
                        <p>暂无归档邮件，新信到达会实时推送</p>
                      )}
                    </div>
                  ) : (
                    messages.map((msg) => {
                      const active = selectedId === msg.id;
                      return (
                        <div
                          key={msg.id}
                          className="rounded-[var(--ds-radius-control)] border p-3 transition-colors"
                          style={{
                            backgroundColor: active
                              ? 'var(--ds-surface-option-active)'
                              : 'var(--ds-surface-card)',
                            borderColor: active
                              ? 'var(--ds-border-hover)'
                              : 'var(--ds-border-default)',
                            borderLeftWidth: msg.unread ? 3 : 1,
                            borderLeftColor: msg.unread
                              ? 'var(--ds-text-primary)'
                              : active
                                ? 'var(--ds-border-hover)'
                                : 'var(--ds-border-default)',
                          }}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <Button
                              type="button"
                              variant="ghost"
                              onClick={() => loadDetail(msg.id)}
                              className="h-auto min-w-0 flex-1 flex-col items-start justify-start gap-1 whitespace-normal p-0 text-left hover:bg-transparent"
                            >
                              <span
                                className={`line-clamp-2 w-full break-words text-[length:var(--ds-font-menu)] leading-snug ${msg.unread ? 'font-semibold' : 'font-medium'}`}
                                style={{ color: 'var(--ds-text-primary)' }}
                              >
                                {msg.subject}
                              </span>
                              <span
                                className="flex w-full items-center justify-between gap-2 text-[length:var(--ds-font-xs)] font-normal"
                                style={{ color: 'var(--ds-text-muted)' }}
                              >
                                <span className="truncate">{msg.from}</span>
                                <span className="shrink-0 tabular-nums">
                                  {formatShortTime(msg.received_at)}
                                </span>
                              </span>
                            </Button>

                            <Tooltip>
                              <TooltipTrigger asChild>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  onClick={() => setDeleteTarget(msg)}
                                  aria-label="删除邮件"
                                  className="shrink-0 opacity-60 hover:opacity-100"
                                >
                                  <Trash2 className="size-3.5" strokeWidth={1.7} />
                                </Button>
                              </TooltipTrigger>
                              <TooltipContent>删除邮件</TooltipContent>
                            </Tooltip>
                          </div>

                          {msg.otp ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              className="mt-2 tabular-nums"
                              style={{
                                backgroundColor: 'var(--ds-status-success-bg)',
                                borderColor: 'var(--ds-status-success-border)',
                                color: 'var(--ds-status-success-text)',
                              }}
                              onClick={() => copyWithFeedback(msg.otp, `验证码 ${msg.otp} 已复制`)}
                            >
                              验证码 {msg.otp}
                              <Copy className="size-3" strokeWidth={1.7} />
                            </Button>
                          ) : null}
                        </div>
                      );
                    })
                  )}
                </div>
              </ScrollArea>
            </div>

            <div
              className={`min-h-0 flex-col ${selectedId ? 'flex' : 'hidden md:flex'}`}
              style={{ backgroundColor: 'var(--ds-surface-card)' }}
            >
              {!selectedId ? (
                <div
                  className="flex flex-1 flex-col items-center justify-center gap-2 text-xs"
                  style={{ color: 'var(--ds-text-muted)' }}
                >
                  <MailOpen className="size-8 opacity-35" strokeWidth={1.7} />
                  <p>从左侧选择一封邮件查看正文</p>
                </div>
              ) : loadingDetail ? (
                <div className="space-y-3 p-5">
                  <Button
                    type="button"
                    variant="link"
                    size="xs"
                    className="px-0 md:hidden"
                    onClick={handleBackToList}
                  >
                    <ArrowLeft className="size-3.5" strokeWidth={1.7} />
                    返回列表
                  </Button>
                  <Skeleton className="h-5 w-2/3" />
                  <Skeleton className="h-3 w-1/2" />
                  <Skeleton className="mt-4 h-48 w-full" />
                </div>
              ) : detailError ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
                  <Button
                    type="button"
                    variant="link"
                    size="xs"
                    className="self-start px-0 md:hidden"
                    onClick={handleBackToList}
                  >
                    <ArrowLeft className="size-3.5" strokeWidth={1.7} />
                    返回列表
                  </Button>
                  <p
                    role="alert"
                    className="max-w-sm text-xs"
                    style={{ color: 'var(--ds-status-danger-text)' }}
                  >
                    {detailError}
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => selectedId && loadDetail(selectedId)}
                  >
                    重试
                  </Button>
                </div>
              ) : detail ? (
                <>
                  <div
                    className="shrink-0 space-y-2 border-b px-5 py-3.5"
                    style={{ borderColor: 'var(--ds-border-default)' }}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <Button
                          type="button"
                          variant="link"
                          size="xs"
                          className="mb-1 px-0 md:hidden"
                          onClick={handleBackToList}
                        >
                          <ArrowLeft className="size-3.5" strokeWidth={1.7} />
                          返回列表
                        </Button>
                        <h3 className="break-words text-[length:var(--ds-font-growth)] font-semibold leading-snug">
                          {detail.subject}
                        </h3>
                        <p
                          className="mt-1 break-all text-xs"
                          style={{
                            color: 'var(--ds-text-muted)',
                            fontFamily: 'var(--ds-font-prose)',
                          }}
                        >
                          {detail.from} · <span className="tabular-nums">{detail.received_at}</span>
                        </p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        {detail.otp ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            className="tabular-nums"
                            style={{
                              backgroundColor: 'var(--ds-status-success-bg)',
                              borderColor: 'var(--ds-status-success-border)',
                              color: 'var(--ds-status-success-text)',
                            }}
                            onClick={() => copyWithFeedback(detail.otp, `验证码 ${detail.otp} 已复制`)}
                          >
                            验证码：{detail.otp}
                            <Copy className="size-3" strokeWidth={1.7} />
                          </Button>
                        ) : null}
                      </div>

                      <JellyRadio
                        compact
                        ariaLabel="邮件视图模式"
                        value={viewMode}
                        onChange={(v: string | number) => setViewMode(v === 'text' ? 'text' : 'html')}
                        items={[
                          { value: 'html', label: '网页', ariaControls: 'mail-panel-html' },
                          { value: 'text', label: '纯文本', ariaControls: 'mail-panel-text' },
                        ]}
                      />
                    </div>

                    {detail.attachments?.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {detail.attachments.map((att, idx) => (
                          <span
                            key={`${att.filename}-${idx}`}
                            className="inline-flex max-w-full items-center gap-1 rounded-[var(--ds-radius-pill)] border px-2 py-0.5 text-[length:var(--ds-font-xs)] tabular-nums"
                            style={{
                              backgroundColor: 'var(--ds-surface-soft)',
                              borderColor: 'var(--ds-border-default)',
                              color: 'var(--ds-text-subtle)',
                            }}
                          >
                            <Paperclip className="size-3 shrink-0" strokeWidth={1.7} />
                            <span className="truncate">{att.filename}</span>
                            <span className="shrink-0">({formatBytes(att.size)})</span>
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>

                  <div className="relative min-h-0 flex-1">
                    <div
                      id="mail-panel-html"
                      hidden={viewMode !== 'html' || !html}
                      className="h-full w-full"
                      style={{ backgroundColor: '#ffffff' }}
                    >
                      <iframe
                        title="邮件 HTML 预览"
                        srcDoc={html}
                        sandbox="allow-popups allow-popups-to-escape-sandbox"
                        referrerPolicy="no-referrer"
                        className="h-full w-full border-0 bg-white"
                      />
                    </div>
                    <div
                      id="mail-panel-text"
                      hidden={viewMode === 'html' && Boolean(html)}
                      className="h-full"
                      style={{ backgroundColor: 'var(--ds-surface-card)' }}
                    >
                      <ScrollArea className="h-full">
                        <pre
                          className="whitespace-pre-wrap break-words p-5 text-sm leading-relaxed"
                          style={{
                            fontFamily: 'var(--ds-font-sans)',
                            color: 'var(--ds-text-primary)',
                            overflowWrap: 'anywhere',
                          }}
                        >
                          {detail.text || '(无纯文本正文)'}
                        </pre>
                      </ScrollArea>
                    </div>
                  </div>
                </>
              ) : null}
            </div>
          </div>
        </SheetContent>
      </Sheet>

      <ConfirmDialog
        open={Boolean(clearSnapshot)}
        onOpenChange={(o) => !o && setClearSnapshot(null)}
        title="清空邮件历史"
        description={
          isVaulted
            ? `确定清空 ${clearSnapshot?.address || address} 下的全部 ${clearSnapshot?.totalCount ?? totalCount} 封邮件吗？\n自用受保护邮箱仅清空邮件记录，不会删除邮箱本身。`
            : `确定清空 ${clearSnapshot?.address || address} 下的全部 ${clearSnapshot?.totalCount ?? totalCount} 封邮件吗？此操作不可恢复。`
        }
        confirmLabel="清空"
        destructive
        onConfirm={handleClearAll}
      />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(o) => !o && setDeleteTarget(null)}
        title="删除邮件"
        description={`确定删除这封邮件吗？\n${deleteTarget?.subject || ''}`}
        confirmLabel="删除"
        destructive
        onConfirm={handleDeleteMessage}
      />
    </>
  );
}
