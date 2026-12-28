import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  Calendar,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Download,
  Globe,
  Inbox,
  KeyRound,
  Link2,
  LogOut,
  Mail,
  MailOpen,
  Mails,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Server,
  Star,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import JellyRadio from '@/components/JellyRadio';
import './mail-layout.css';
import './aliases-r51.css';
import { AccountMark } from '../components/AccountMark';
import { useAccountTransition } from '../components/accountTransition';
import { useAccountLight } from '../components/useAccountLight';
import { AccountModal } from '../components/AccountModal';
import { AliasCreateModal } from '../components/AliasCreateModal';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { InlineCopyButton } from '../components/InlineCopyButton';
import { MaddyRelayModal } from '../components/MaddyRelayModal';
import {
  StatusDot,
  SyncStatusBadge,
  type StatusDotTone,
} from '../components/MailBadges';
import { RotateCredentialDialog, type RotationTarget } from '../components/RotateCredentialDialog';
import { useAliasMailRefresh } from '../components/useAliasMailRefresh';
import { NoteModal } from '../components/NoteModal';
import { useAuthCore, useUnreadMap, useVaultUnread } from '../context/AuthContext';
import { PageTopbar } from '../context/TopbarContext';
import { api, ApiError } from '../lib/api';
import {
  downloadTextFile,
  formatAccountDisplay,
  formatImapExportLine,
  formatLegacyDirectLink,
  formatShortTime,
  groupAliasesByDate,
  hasImapCredentials,
  hasLegacyDirectLink,
  isCustomAccount,
  parseStrictPositiveInt,
  resolveAbsoluteUrl,
} from '../lib/format';
import type { Account, AliasItem, AppleSessionInfo, AutoCreationInfo } from '../lib/types';

interface BatchProgress {
  label: string;
  completed: number;
  total: number;
}

function isAutoCreationActive(info: AutoCreationInfo | null): boolean {
  if (!info) return false;
  const state = (info.task_state || info.status || '').toLowerCase();
  const target = Number(info.target_count || 0);
  const completed = Number(info.completed_count || 0);
  if (
    ['completed', 'done', 'finished', 'succeeded', 'success'].includes(state) ||
    (target > 0 && completed >= target && !info.enabled)
  ) {
    return false;
  }
  if (state.includes('paus')) return true;
  return Boolean(info.enabled);
}

function autoCreationStatus(info: AutoCreationInfo): {
  label: string;
  tone: StatusDotTone;
} {
  const state = (info.task_state || info.status || '').toLowerCase();
  const completed = Number(info.completed_count || 0);
  const target = Number(info.target_count || 0);
  if (!isAutoCreationActive(info)) {
    return { label: '无进行中任务', tone: 'muted' };
  }
  const progressText = target > 0 ? ` · ${completed} / ${target}` : '';
  if (state.includes('paus')) return { label: `已暂停${progressText}`, tone: 'warn' };
  return { label: `进行中${progressText}`, tone: 'ok' };
}

function useAccountsReturnPath() {
  const search = useLocation().state?.accountsSearch;
  return typeof search === 'string' && search.startsWith('?') ? `/accounts${search}` : '/accounts';
}

export function AccountDetailPage() {
  const navigate = useNavigate();
  const accountsPath = useAccountsReturnPath();
  const { id } = useParams();
  const rawId = (id || '').trim();
  const validId = /^\d+$/.test(rawId) ? Number(rawId) : 0;
  if (!Number.isSafeInteger(validId) || validId <= 0) {
    return (
      <>
        <PageTopbar
          leading={
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="h-7 gap-1 px-2 text-[12px]"
              onClick={() => navigate(accountsPath)}
              aria-label="返回主号管理"
            >
              <ArrowLeft className="size-3.5" strokeWidth={1.7} />
              <span>主号管理</span>
            </Button>
          }
          title="主号详情"
        />
        <div className="op-card space-y-3 p-6 text-center">
          <p className="text-[13px] text-[var(--op-text-3)]">未找到该主号</p>
          <Button variant="outline" size="sm" asChild>
            <Link to={accountsPath}>返回主号列表</Link>
          </Button>
        </div>
      </>
    );
  }
  return <AccountDetailContent key={validId} accountId={validId} />;
}

function AccountDetailContent({ accountId }: { accountId: number }) {
  const transition = useAccountTransition(accountId, 'detail');
  const { handlers, light } = useAccountLight();
  const navigate = useNavigate();
  const accountsPath = useAccountsReturnPath();
  const { openInbox, copyWithFeedback, refreshUnread, refreshVaultUnread } = useAuthCore();
  const unreadMap = useUnreadMap();
  const vaultUnread = useVaultUnread();

  const [account, setAccount] = useState<Account | null>(null);
  const [aliases, setAliases] = useState<AliasItem[]>([]);
  const [appleSession, setAppleSession] = useState<AppleSessionInfo | null>(null);
  const [autoCreation, setAutoCreation] = useState<AutoCreationInfo | null>(null);
  const [vaultCount, setVaultCount] = useState<number | null>(null);
  const [vaultError, setVaultError] = useState('');
  const [detailError, setDetailError] = useState('');
  const [lastUpdate, setLastUpdate] = useState('');
  const vaultSeq = useRef(0);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [syncingApple, setSyncingApple] = useState(false);

  const [randomCount, setRandomCount] = useState('10');
  const [randomBusy, setRandomBusy] = useState(false);
  const [autoTargetCount, setAutoTargetCount] = useState('10');
  const [autoBusy, setAutoBusy] = useState(false);
  const [createNowBusy, setCreateNowBusy] = useState(false);
  const [createNowCooldown, setCreateNowCooldown] = useState(0);
  const [mailHost, setMailHost] = useState('');
  const [mailHostState, setMailHostState] = useState<'loading' | 'ready' | 'error'>('loading');
  const mailHostReqSeqRef = useRef(0);

  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchProgress, setBatchProgress] = useState<BatchProgress | null>(null);
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false);
  const [openGroupKeys, setOpenGroupKeys] = useState<Set<string>>(new Set());
  const initialGroupRef = useRef(false);
  const prevQueryRef = useRef('');
  const reqSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const syncTimerRef = useRef<number | null>(null);

  const [editOpen, setEditOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [deleteAccountOpen, setDeleteAccountOpen] = useState(false);
  const [appleLogoutOpen, setAppleLogoutOpen] = useState(false);
  const [maddyOpen, setMaddyOpen] = useState(false);
  const [vaultTarget, setVaultTarget] = useState<AliasItem | null>(null);
  const [labelTarget, setLabelTarget] = useState<AliasItem | null>(null);
  const [deleteAliasTarget, setDeleteAliasTarget] = useState<AliasItem | null>(null);

  // Apple 2FA auth dialog
  const [appleOpen, setAppleOpen] = useState(false);
  const [appleStep, setAppleStep] = useState<'password' | 'verify'>('password');
  const [appleId, setAppleId] = useState('');
  const [appleRegion, setAppleRegion] = useState<'global' | 'cn'>('global');
  const [applePassword, setApplePassword] = useState('');
  const [appleCode, setAppleCode] = useState('');
  const [challengeId, setChallengeId] = useState('');
  const [appleFlow, setAppleFlow] = useState('');
  const [appleBusy, setAppleBusy] = useState(false);
  const appleAttempt = useRef<symbol | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      appleAttempt.current = null;
      if (syncTimerRef.current) {
        window.clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
      }
    };
  }, []);

  const refreshMailHost = useCallback(() => {
    const seq = ++mailHostReqSeqRef.current;
    setMailHostState('loading');
    api
      .listDomains()
      .then((res) => {
        if (!mountedRef.current || seq !== mailHostReqSeqRef.current) return;
        setMailHost(res.mail_host || '');
        setMailHostState('ready');
      })
      .catch(() => {
        if (!mountedRef.current || seq !== mailHostReqSeqRef.current) return;
        setMailHost('');
        setMailHostState('error');
      });
  }, []);

  useEffect(() => {
    refreshMailHost();
  }, [refreshMailHost]);

  useEffect(() => {
    if (createNowCooldown <= 0) return;
    const timer = window.setInterval(() => {
      setCreateNowCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [createNowCooldown > 0]);

  const loadVaultCount = useCallback(async () => {
    const seq = ++vaultSeq.current;
    try {
      const res = await api.listVault({ accountId });
      if (!mountedRef.current || seq !== vaultSeq.current) return;
      setVaultCount(typeof res.account_vault_count === 'number' ? res.account_vault_count : res.items.length);
      setVaultError('');
    } catch (err) {
      if (!mountedRef.current || seq !== vaultSeq.current) return;
      setVaultCount(null);
      setVaultError(err instanceof Error && err.message ? err.message : '读取失败');
    }
  }, [accountId]);

  const loadDetail = useCallback(
    async (silent = false, mailOnly = false) => {
      if (!accountId) return;
      const seq = ++reqSeqRef.current;
      if (!silent) setLoading(true);
      try {
        if (!mailOnly) void loadVaultCount();
        const res = await api.getAccountDetail(accountId);
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        if (res.account.id !== accountId) throw new Error('主号详情与请求不匹配');
        setDetailError('');
        setLastUpdate(new Date().toLocaleTimeString());
        setAccount(res.account);
        setAliases(res.aliases);
        setAppleSession(res.apple_session || null);
        setAutoCreation(res.auto_creation || null);
        if (mailOnly) return;
        if (
          isAutoCreationActive(res.auto_creation || null) &&
          res.auto_creation?.target_count &&
          res.auto_creation.target_count > 0
        ) {
          setAutoTargetCount(String(res.auto_creation.target_count));
        } else {
          setAutoTargetCount((prev) => {
            const parsed = parseStrictPositiveInt(prev, 1, 1000);
            return parsed ? prev : '10';
          });
        }
      } catch (err) {
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        if (err instanceof ApiError && err.status === 404) {
          setAccount(null);
          setAliases([]);
          setDetailError('');
        } else {
          setDetailError(err instanceof Error && err.message ? err.message : '加载主号详情失败');
        }
      } finally {
        if (mountedRef.current && seq === reqSeqRef.current) setLoading(false);
      }
    },
    [accountId, loadVaultCount]
  );

  useAliasMailRefresh(aliases, () => loadDetail(true, true));

  useEffect(() => {
    loadDetail(false);
  }, [loadDetail]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return aliases;
    return aliases.filter(
      (a) => a.address.toLowerCase().includes(q) || (a.label || '').toLowerCase().includes(q)
    );
  }, [aliases, query]);

  const groups = useMemo(() => groupAliasesByDate(filtered), [filtered]);
  const filteredIds = useMemo(() => new Set(filtered.map((x) => x.id)), [filtered]);

  useEffect(() => {
    setSelectedIds((prev) => {
      const next = new Set<number>();
      prev.forEach((id) => {
        if (filteredIds.has(id)) next.add(id);
      });
      if (next.size === prev.size) return prev;
      return next;
    });
  }, [filteredIds]);

  useEffect(() => {
    if (initialGroupRef.current) return;
    if (groups.length === 0) return;
    initialGroupRef.current = true;
    setOpenGroupKeys(new Set([groups[0].key]));
  }, [groups]);

  useEffect(() => {
    const q = query.trim();
    const prev = prevQueryRef.current;
    if (q && q !== prev) {
      setOpenGroupKeys(new Set(groups.map((g) => g.key)));
    } else if (!q && prev) {
      setOpenGroupKeys(new Set(groups[0] ? [groups[0].key] : []));
    }
    prevQueryRef.current = q;
  }, [query, groups]);

  const appleAuthenticated = useMemo(() => {
    if (!appleSession) return false;
    const st = (appleSession.status || '').toLowerCase();
    if (['authenticated', 'active', 'connected', 'valid', 'ok'].includes(st)) return true;
    if (['unauthenticated', 'expired', 'logged_out', 'none'].includes(st)) return false;
    return Boolean(appleSession.authenticated_at || appleSession.expires_at);
  }, [appleSession]);

  const selectedItems = useMemo(
    () => filtered.filter((x) => selectedIds.has(x.id)),
    [filtered, selectedIds]
  );
  const selectionKey = selectedItems.map((item) => item.id).join(',');
  useEffect(() => { setBatchDeleteOpen(false); }, [selectionKey]);
  const imapEligible = useMemo(() => selectedItems.filter(hasImapCredentials), [selectedItems]);

  const custom = isCustomAccount(account);
  const singleAccountList = useMemo(() => (account ? [account] : []), [account]);
  const maddyConnected =
    mailHostState === 'ready' &&
    Boolean(
      account?.imap_host &&
        mailHost &&
        account.imap_host.trim().toLowerCase() === mailHost.trim().toLowerCase()
    );
  const relayStatus = useMemo(() => {
    if (mailHostState === 'loading') {
      return { tone: 'muted' as const, label: '转发状态检测中' };
    }
    if (mailHostState === 'error' || !mailHost) {
      return { tone: 'muted' as const, label: '转发状态未知' };
    }
    if (maddyConnected) return { tone: 'ok' as const, label: 'Maddy 转发已绑定' };
    return { tone: 'muted' as const, label: 'iCloud 直连' };
  }, [maddyConnected, mailHostState, mailHost]);

  const refreshUnreadNow = () => {
    void refreshUnread();
    void refreshVaultUnread();
  };

  const handleSync = async () => {
    if (!account) return;
    setSyncing(true);
    try {
      await api.syncAccount(account.id);
      toast.success('已触发同步');
      if (syncTimerRef.current) window.clearTimeout(syncTimerRef.current);
      syncTimerRef.current = window.setTimeout(() => {
        syncTimerRef.current = null;
        loadDetail(true);
        refreshUnreadNow();
      }, 600);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '同步失败');
    } finally {
      setSyncing(false);
    }
  };

  const handleSyncAppleAliases = async () => {
    if (!account) return;
    setSyncingApple(true);
    try {
      const s = await api.syncAppleAliases(account.id);
      toast.success(`已同步苹果隐藏邮箱（新增 ${s.created_count || 0} 个）`);
      loadDetail(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '同步别名失败');
    } finally {
      setSyncingApple(false);
    }
  };

  const closeAppleDialog = () => {
    appleAttempt.current = null;
    setAppleBusy(false);
    setAppleOpen(false);
    setApplePassword('');
    setAppleCode('');
    setChallengeId('');
    setAppleFlow('');
  };

  const openAppleDialog = () => {
    appleAttempt.current = null;
    setAppleBusy(false);
    setAppleStep('password');
    setAppleId(appleSession?.apple_id || account?.email || '');
    setAppleRegion(appleSession?.region === 'cn' ? 'cn' : 'global');
    setApplePassword('');
    setAppleCode('');
    setChallengeId('');
    setAppleFlow('');
    setAppleOpen(true);
  };

  const handleAppleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!account || !appleOpen || appleAttempt.current) return;
    const attempt = Symbol();
    appleAttempt.current = attempt;
    setAppleBusy(true);
    try {
      if (appleStep === 'password') {
        if (!appleId.trim()) {
          toast.error('请输入 Apple ID');
          return;
        }
        if (!applePassword) {
          toast.error('请输入 Apple 账户密码');
          return;
        }
        const res = await api.startAppleAuth(account.id, {
          apple_id: appleId,
          password: applePassword,
          region: appleRegion,
        });
        if (appleAttempt.current !== attempt) return;
        setAppleFlow(res.flow || '');
        if (
          res.challenge_id ||
          res.status === 'verification_required' ||
          res.status === '2fa_required'
        ) {
          setChallengeId(res.challenge_id || '');
          setAppleStep('verify');
          toast.info('请输入 Apple 双重认证验证码');
        } else {
          toast.success('Apple 会话已连接');
          closeAppleDialog();
          loadDetail(true);
        }
      } else {
        if (!appleCode.trim()) {
          toast.error('请输入 6 位双重认证验证码');
          return;
        }
        await api.verifyAppleAuth(account.id, {
          code: appleCode,
          challenge_id: challengeId,
          flow: appleFlow || undefined,
        });
        if (appleAttempt.current !== attempt) return;
        toast.success('Apple 双重认证成功');
        closeAppleDialog();
        loadDetail(true);
      }
    } catch (err) {
      if (appleAttempt.current !== attempt) return;
      toast.error(err instanceof Error ? err.message : 'Apple 认证失败');
    } finally {
      if (appleAttempt.current === attempt) {
        appleAttempt.current = null;
        setAppleBusy(false);
      }
    }
  };

  const handleAppleLogout = async () => {
    if (!account) return;
    try {
      await api.clearAppleAuth(account.id);
      toast.success('已退出 Apple 登录');
      setAppleLogoutOpen(false);
      loadDetail(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '退出 Apple 登录失败');
    }
  };

  const handleDeleteAccount = async () => {
    if (!account) return;
    try {
      await api.deleteAccount(account.id);
      toast.success('主号已删除');
      navigate(accountsPath);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除失败');
    }
  };

  const handleRandomGenerate = async () => {
    if (!account) return;
    const count = parseStrictPositiveInt(randomCount, 1, 1000);
    if (count === null) {
      toast.error('数量请输入 1 到 1000 之间的整数');
      return;
    }
    setRandomBusy(true);
    try {
      const created = await api.createRandomAliases(account.id, count);
      toast.success(`已随机生成 ${created} 个邮箱`);
      loadDetail(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '生成失败');
    } finally {
      setRandomBusy(false);
    }
  };

  const handleCreateAliasNow = async () => {
    if (!account || createNowBusy || createNowCooldown > 0) return;
    setCreateNowBusy(true);
    try {
      const alias = await api.createAliasNow(account.id);
      toast.success(`已立即创建 ${alias.address}`);
      setCreateNowCooldown(15);
      loadDetail(true);
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        toast.error(err.message || '创建过于频繁，请稍后再试');
      } else {
        toast.error(err instanceof Error ? err.message : '立即创建失败');
      }
    } finally {
      setCreateNowBusy(false);
    }
  };

  const handleAutoCreation = async (enabled: boolean) => {
    if (!account) return;
    let targetCount: number | undefined;
    if (enabled) {
      const parsed = parseStrictPositiveInt(autoTargetCount, 1, 1000);
      if (parsed === null) {
        toast.error('目标数量请输入 1 到 1000 之间的整数');
        return;
      }
      targetCount = parsed;
    }
    setAutoBusy(true);
    try {
      await api.updateAutoCreation(account.id, enabled, targetCount);
      toast.success(enabled ? '已提交自动生成任务' : '已停止自动生成任务');
      loadDetail(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '操作失败');
    } finally {
      setAutoBusy(false);
    }
  };

  const getLinkCopyValue = async (item: AliasItem, kind: 'otp' | 'view') => {
    try {
      const link = await api.getViewLink(item.address);
      if (kind === 'view') return link.short_view_url;
      const shortOtpUrl = link.short_code ? link.short_otp_url : '';
      const otpUrl = shortOtpUrl || resolveAbsoluteUrl(item.otp_url_path);
      if (!otpUrl) {
        toast.error('未获取到取码链接');
        return null;
      }
      return `${item.address}----${otpUrl}`;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '获取失败');
      return null;
    }
  };

  const copyMenuLink = async (item: AliasItem, kind: 'otp' | 'view') => {
    const value = await getLinkCopyValue(item, kind);
    if (value !== null) {
      await copyWithFeedback(value, kind === 'otp' ? '已复制取码短链' : '已复制查看链接');
    }
  };

  const handleVaultAdd = async (note: string) => {
    if (!vaultTarget) return;
    await api.addToVault(vaultTarget.address, note);
    toast.success('已移入自用收藏');
    setVaultTarget((current) => current === vaultTarget ? null : current);
    refreshUnread();
    refreshVaultUnread();
    loadDetail(true);
  };

  const handleLabelSave = async (label: string) => {
    if (!labelTarget) return;
    await api.patchAlias(labelTarget.id, { label });
    toast.success('邮箱标签已更新');
    setLabelTarget((current) => current === labelTarget ? null : current);
    loadDetail(true);
  };

  const handleToggleEnabled = async (item: AliasItem) => {
    try {
      await api.patchAlias(item.id, { enabled: !item.enabled });
      toast.success(item.enabled ? '已停用' : '已启用');
      loadDetail(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '操作失败');
    }
  };

  const [rotation, setRotation] = useState<RotationTarget | null>(null);
  const handleRotate = ({ id, address }: AliasItem, mode: RotationTarget['mode']) => {
    setRotation({ id, address, mode });
  };

  const handleDeleteAlias = async () => {
    if (!deleteAliasTarget) return;
    try {
      await api.deleteAlias(deleteAliasTarget.id);
      toast.success('已删除');
      setDeleteAliasTarget(null);
      refreshUnread();
      loadDetail(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除失败');
    }
  };

  const prepareBatchLinks = async (kind: 'otp' | 'view', exportFile = false) => {
    const targets = selectedItems;
    if (targets.length === 0) {
      toast.info('请先选择邮箱');
      return null;
    }
    if (exportFile) setBatchBusy(true);
    try {
      const label = exportFile
        ? '正在导出 TXT'
        : kind === 'otp'
          ? '正在批量复制取码'
          : '正在批量复制查看链接';
      setBatchProgress({ label, completed: 0, total: targets.length });
      const lines: string[] = [];
      let skippedVaultCount = 0;
      for (let i = 0; i < targets.length; i += 200) {
        const chunkItems = targets.slice(i, i + 200);
        const res = await api.batchShortLinks(chunkItems.map((x) => x.address));
        const skippedSet = new Set(
          (res.skipped_vault_addresses || []).map((a) => a.toLowerCase())
        );
        for (const item of chunkItems) {
          const addrKey = item.address.toLowerCase();
          if (skippedSet.has(addrKey)) {
            skippedVaultCount += 1;
            continue;
          }
          const entry = res.items[addrKey];
          if (kind === 'otp') {
            if (entry?.short_otp_url) {
              lines.push(`${entry.address || item.address}----${entry.short_otp_url}`);
            } else if (!entry && item.enabled) {
              const fallback = resolveAbsoluteUrl(item.otp_url_path);
              if (fallback) lines.push(`${item.address}----${fallback}`);
            }
          } else if (entry?.short_view_url) {
            lines.push(entry.short_view_url);
          }
        }
        setBatchProgress({
          label,
          completed: Math.min(i + chunkItems.length, targets.length),
          total: targets.length,
        });
      }
      const skippedNote =
        skippedVaultCount > 0 ? `（已跳过 ${skippedVaultCount} 个自用隔离邮箱）` : '';
      if (lines.length === 0) {
        if (skippedVaultCount > 0) {
          toast.info(`所选 ${skippedVaultCount} 个邮箱均为自用隔离邮箱，已跳过导出`);
        } else {
          toast.info('未获取到可用短链');
        }
        return null;
      }
      if (exportFile) {
        downloadTextFile(
          `yuond-mail-${kind}-${new Date().toISOString().slice(0, 10)}.txt`,
          lines.join('\n')
        );
        toast.success(`已导出 ${lines.length} 条${skippedNote}`);
        return null;
      }
      if (lines.length < targets.length) {
        toast.info(`已获取 ${lines.length} 条${kind === 'otp' ? '取码' : '查看链接'}${skippedNote}`);
      }
      return lines.join('\n');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '批量获取短链失败');
      return null;
    } finally {
      if (exportFile) setBatchBusy(false);
      setBatchProgress(null);
    }
  };

  const getBatchImapValue = async () => {
    if (imapEligible.length === 0) {
      toast.info('所选邮箱没有完整 IMAP 凭证');
      return null;
    }
    return imapEligible.map(formatImapExportLine).join('\n');
  };

  const handleBatchDelete = async () => {
    const ids = selectedItems.map((item) => item.id);
    if (ids.length === 0) return;
    setBatchBusy(true);
    setBatchDeleteOpen(false);
    setBatchProgress({ label: '正在批量删除', completed: 0, total: ids.length });
    let okCount = 0;
    let failCount = 0;
    for (const [index, aliasId] of ids.entries()) {
      try {
        await api.deleteAlias(aliasId);
        okCount += 1;
      } catch {
        failCount += 1;
      }
      setBatchProgress({ label: '正在批量删除', completed: index + 1, total: ids.length });
    }
    setBatchProgress(null);
    setBatchBusy(false);
    setSelectedIds(new Set());
    if (failCount > 0) toast.warning(`已删除 ${okCount} 个，跳过/失败 ${failCount} 个`);
    else toast.success(`已删除 ${okCount} 个隐私邮箱`);
    refreshUnread();
    loadDetail(true);
  };

  const toggleGroup = (key: string) => {
    setOpenGroupKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleOne = (id: number, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const groupSelectionState = (items: AliasItem[]): boolean | 'indeterminate' => {
    const count = items.filter((x) => selectedIds.has(x.id)).length;
    if (count === 0) return false;
    if (count === items.length) return true;
    return 'indeterminate';
  };

  const toggleGroupSelection = (items: AliasItem[], checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      items.forEach((item) => {
        if (checked) next.add(item.id);
        else next.delete(item.id);
      });
      return next;
    });
  };

  const backButton = (
    <Button
      type="button"
      variant="outline"
      size="xs"
      className="h-7 gap-1 px-2 text-[12px] max-sm:w-7 max-sm:px-0"
      onClick={event => {
        transition.capture(event);
        navigate(accountsPath);
      }}
      aria-label="返回主号管理"
    >
      <ArrowLeft className="size-3.5" strokeWidth={1.7} />
      <span className="hidden sm:inline">主号管理</span>
    </Button>
  );

  if (loading && !account) {
    return (
      <>
        <PageTopbar leading={backButton} title="主号详情" />
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
            <div className="op-card-recessed space-y-3 p-5 xl:col-span-5">
              <Skeleton className="h-6 w-48" />
              <Skeleton className="h-14 w-full" />
            </div>
            <div className="op-card space-y-3 p-5 xl:col-span-7">
              <Skeleton className="h-6 w-44" />
              <Skeleton className="h-14 w-full" />
            </div>
          </div>
          <div className="op-card space-y-3 p-5">
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-44 w-full" />
          </div>
        </div>
      </>
    );
  }

  if (!account) {
    return (
      <>
        <PageTopbar leading={backButton} title="主号详情" />
        <div className="op-card space-y-3 p-6 text-center">
          {detailError ? (
            <div role="alert" className="space-y-2 break-all text-[13px]">
              <p>主号详情加载失败 · {detailError}</p>
              <Button variant="outline" size="sm" onClick={() => void loadDetail()}>重试</Button>
            </div>
          ) : <p className="text-[13px] text-[var(--op-text-3)]">未找到该主号</p>}
          <Button variant="outline" size="sm" asChild>
            <Link to={accountsPath}>返回主号列表</Link>
          </Button>
        </div>
      </>
    );
  }

  const suffix =
    (account.email_suffix || account.email?.replace(/^custom@/, '') || '').replace(/^@/, '') ||
    '<suffix>';
  const displayName = formatAccountDisplay(account);
  const identity = custom ? `@${suffix}` : account.email;
  const autoStatus = autoCreation ? autoCreationStatus(autoCreation) : null;
  const autoActive = isAutoCreationActive(autoCreation);
  const autoCompleted = Number(autoCreation?.completed_count || 0);
  const autoTarget = Number(autoCreation?.target_count || 0);
  const autoPct = autoTarget > 0 ? Math.min(100, Math.round((autoCompleted / autoTarget) * 100)) : 0;
  const autoLastSummary =
    !autoActive && autoCreation?.last_created_at
      ? `上次自动创建 ${formatShortTime(autoCreation.last_created_at)}${
          autoTarget > 0 && autoCompleted >= autoTarget
            ? `（已完成 ${autoCompleted}/${autoTarget}）`
            : ''
        }`
      : '按计划自动补充 iCloud 隐藏邮箱';
  const appleRegionLabel = appleSession?.region === 'cn' ? '中国大陆' : '全球';
  const allFilteredSelected =
    filtered.length > 0 && filtered.every((x) => selectedIds.has(x.id));
  const someFilteredSelected = selectedIds.size > 0 && !allFilteredSelected;
  const allGroupsOpen = groups.length > 0 && groups.every((g) => openGroupKeys.has(g.key));
  const hasQuery = Boolean(query.trim());
  const clearSearch = () => {
    setQuery('');
    document.getElementById('account-alias-search')?.focus();
  };
  const selectLabel = `${hasQuery ? '全选匹配的' : '全选'} ${filtered.length} 个${allGroupsOpen ? '' : '（含折叠组）'}`;
  const collapsedCount = groups.reduce((sum, group) => openGroupKeys.has(group.key)
    ? sum
    : sum + group.items.filter((item) => selectedIds.has(item.id)).length, 0);
  const revealSelected = () => {
    setOpenGroupKeys(new Set(groups.filter((group) =>
      group.items.some((item) => selectedIds.has(item.id))).map((group) => group.key)));
    requestAnimationFrame(() => document.querySelector<HTMLElement>('#alias-date-directories [data-state="selected"]')?.focus());
  };
  const batchPct =
    batchProgress && batchProgress.total > 0
      ? Math.round((batchProgress.completed / batchProgress.total) * 100)
      : 0;

  const externalUnread = aliases.reduce(
    (sum, item) => sum + (unreadMap[item.address.toLowerCase()]?.unread || 0),
    0
  );
  const rawVaultUnread = vaultUnread?.byAccount[accountId];
  const vaultAccountUnread =
    vaultUnread === null ? null : typeof rawVaultUnread === 'number' ? rawVaultUnread : 0;
  const totalUnread =
    vaultAccountUnread === null ? null : externalUnread + vaultAccountUnread;

  const syncState: { tone: StatusDotTone; label: string } =
    account.last_sync_status === 'ok'
      ? { tone: 'ok', label: '同步正常' }
      : account.last_sync_status === 'error'
        ? { tone: 'err', label: '同步异常' }
        : { tone: 'warn', label: '待同步' };

  const topbarBadge = !account.enabled ? (
    <StatusDot pill tone="muted" label="已停用" className="max-xl:hidden" />
  ) : (
    <StatusDot pill tone={syncState.tone} label={syncState.label} className="max-xl:hidden" />
  );

  return (
    <>
      <PageTopbar
        leading={backButton}
        title={displayName}
        badge={topbarBadge}
        actions={
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="op-topbar-btn hidden xl:inline-flex"
              onClick={handleSync}
              disabled={syncing}
              aria-label="立即同步"
            >
              <RefreshCw className={`size-3.5 ${syncing ? 'animate-spin' : ''}`} strokeWidth={1.7} />
              <span>同步</span>
            </Button>

            {!custom ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="op-topbar-btn hidden sm:inline-flex tabular-nums"
                  onClick={handleCreateAliasNow}
                  disabled={
                    !account.enabled ||
                    !appleAuthenticated ||
                    createNowBusy ||
                    createNowCooldown > 0
                  }
                  aria-label="立即创建 1 个隐藏邮箱"
                >
                  {createNowBusy ? (
                    <RefreshCw className="size-3.5 animate-spin" strokeWidth={1.7} />
                  ) : (
                    <Zap className="size-3.5" strokeWidth={1.7} />
                  )}
                  <span className="hidden xl:inline">
                    {createNowCooldown > 0 ? `${createNowCooldown}s` : '立即创建 1 个'}
                  </span>
                  <span className="xl:hidden">
                    {createNowCooldown > 0 ? `${createNowCooldown}s` : '立即创建'}
                  </span>
                </Button>

                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="op-topbar-btn hidden xl:inline-flex"
                  onClick={() => setCreateOpen(true)}
                  aria-label="手动新建邮箱"
                >
                  <Plus className="size-3.5" strokeWidth={1.7} />
                  <span>新建</span>
                </Button>

                <Button
                  type="button"
                  size="sm"
                  className="op-topbar-btn max-sm:w-[30px] max-sm:px-0"
                  onClick={() => setMaddyOpen(true)}
                  aria-label={maddyConnected ? 'Maddy 转发设置' : '接入 Maddy 转发'}
                >
                  <Server className="size-3.5" strokeWidth={1.7} />
                  <span className="hidden sm:inline">
                    {maddyConnected ? 'Maddy 转发' : '接入 Maddy'}
                  </span>
                </Button>
              </>
            ) : (
              <Button
                type="button"
                size="sm"
                className="op-topbar-btn max-sm:w-[30px] max-sm:px-0"
                onClick={() => setCreateOpen(true)}
                aria-label="新建隐私邮箱"
              >
                <Plus className="size-3.5" strokeWidth={1.7} />
                <span className="hidden sm:inline">新建邮箱</span>
              </Button>
            )}

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  className="op-topbar-btn w-[30px]"
                  aria-label="主号更多操作"
                >
                  <MoreHorizontal className="size-4" strokeWidth={1.7} />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-48">
                <DropdownMenuItem
                  className="xl:hidden"
                  onClick={handleSync}
                  disabled={syncing}
                >
                  <RefreshCw
                    className={`size-3.5 ${syncing ? 'animate-spin' : ''}`}
                    strokeWidth={1.7}
                  />
                  立即同步
                </DropdownMenuItem>
                {!custom ? (
                  <>
                    <DropdownMenuItem
                      className="sm:hidden"
                      onClick={handleCreateAliasNow}
                      disabled={
                        !account.enabled ||
                        !appleAuthenticated ||
                        createNowBusy ||
                        createNowCooldown > 0
                      }
                    >
                      <Zap className="size-3.5" strokeWidth={1.7} />
                      {createNowCooldown > 0
                        ? `立即创建 (${createNowCooldown}s)`
                        : '立即创建 1 个隐藏邮箱'}
                    </DropdownMenuItem>
                    <DropdownMenuItem className="xl:hidden" onClick={() => setCreateOpen(true)}>
                      <Plus className="size-3.5" strokeWidth={1.7} />
                      手动新建邮箱
                    </DropdownMenuItem>
                  </>
                ) : null}
                <DropdownMenuItem onClick={() => setEditOpen(true)}>
                  <Pencil className="size-3.5" strokeWidth={1.7} />
                  编辑主号
                </DropdownMenuItem>
                {!custom ? (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onClick={openAppleDialog}>
                      <KeyRound className="size-3.5" strokeWidth={1.7} />
                      Apple 登录 / 2FA
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={handleSyncAppleAliases} disabled={syncingApple}>
                      <RefreshCw
                        className={`size-3.5 ${syncingApple ? 'animate-spin' : ''}`}
                        strokeWidth={1.7}
                      />
                      {syncingApple ? '拉取中…' : '拉取隐藏邮箱'}
                    </DropdownMenuItem>
                    {appleAuthenticated ? (
                      <DropdownMenuItem onClick={() => setAppleLogoutOpen(true)}>
                        <LogOut className="size-3.5" strokeWidth={1.7} />
                        退出 Apple 登录
                      </DropdownMenuItem>
                    ) : null}
                  </>
                ) : null}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  onClick={() => setDeleteAccountOpen(true)}
                >
                  <Trash2 className="size-3.5" strokeWidth={1.7} />
                  删除主号
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        }
      />

      <div className="mail-page account-page">
        {detailError && (
          <div role="alert" className="op-card flex flex-wrap items-center gap-2 break-all p-3 text-xs">
            <span>详情更新失败 · {detailError} · 上次成功于 {lastUpdate}</span>
            <Button variant="outline" size="xs" onClick={() => { void loadDetail(true); refreshUnreadNow(); }}>重试</Button>
          </div>
        )}
        {vaultError && (
          <div role="alert" className="op-card flex flex-wrap items-center gap-2 break-all p-3 text-xs">
            <span>自用收藏数量未知 · {vaultError}</span>
            <Button variant="outline" size="xs" onClick={() => void loadVaultCount()}>重试</Button>
          </div>
        )}
        {mailHostState === 'error' && (
          <div role="alert" className="op-card flex flex-wrap items-center gap-2 p-3 text-xs">
            转发配置读取失败
            <Button variant="outline" size="xs" onClick={refreshMailHost}>重试</Button>
          </div>
        )}
        {/* Top 5:7 Asymmetric Command Deck */}
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
          <section className="op-card acct-identity-card account-surface xl:col-span-5" {...handlers}>
            {light}
            <div className="space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
                <div ref={transition.ref} className="flex min-w-0 max-w-full items-center gap-3">
                  <AccountMark name={displayName} custom={custom} />
                  <div className="min-w-0">
                    <h2 data-account-name="" className="text-[15px] font-semibold leading-snug tracking-[-0.01em] text-[var(--op-text-1)] [overflow-wrap:anywhere]">
                      {displayName}
                    </h2>
                    <p className="mt-0.5 text-[11.5px] text-[var(--op-text-3)] [overflow-wrap:anywhere]">
                      {custom ? '自建域名' : 'iCloud'} 主号 #{account.id}
                      {identity && identity !== displayName ? ` · ${identity}` : ''}
                    </p>
                  </div>
                </div>

                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  className="h-7 shrink-0 gap-1 bg-[var(--op-sheet)] px-2 text-[11.5px]"
                  asChild
                >
                  <Link to={`/vault?account=${account.id}`}>
                    <Star className="size-3 text-[var(--op-status-warn)]" strokeWidth={1.7} />
                    <span className="tabular-nums">
                      自用收藏 · {vaultCount ?? '未知'}
                    </span>
                  </Link>
                </Button>
              </div>

              {/* Independent Enabled, Sync & Relay Status Strip */}
              <div className="flex flex-wrap items-center gap-1.5">
                <StatusDot
                  pill
                  tone={account.enabled ? 'ok' : 'muted'}
                  label={account.enabled ? '主号已启用' : '主号已停用'}
                />
                {syncState.tone === 'err' && account.last_sync_error ? (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className="inline-flex cursor-help">
                        <StatusDot pill tone={syncState.tone} label={syncState.label} />
                      </span>
                    </TooltipTrigger>
                    <TooltipContent className="max-w-[320px] break-all">
                      {account.last_sync_error}
                    </TooltipContent>
                  </Tooltip>
                ) : (
                  <StatusDot pill tone={syncState.tone} label={syncState.label} />
                )}
                {!custom ? (
                  <StatusDot
                    pill
                    tone={relayStatus.tone}
                    label={relayStatus.label}
                  />
                ) : null}
              </div>

              {account.last_sync_error ? (
                <p className="mail-error-box">{account.last_sync_error}</p>
              ) : null}
            </div>

            <div
              className="grid grid-cols-3 gap-3 border-t pt-3.5 [&_.acct-metric-label]:text-[var(--op-text-2)]"
              style={{ borderColor: 'var(--op-border-subtle)' }}
            >
              <div className="min-w-0">
                <div className="acct-metric-label">
                  <Mail aria-hidden="true" />邮箱总数
                </div>
                <div className="mt-1 text-[20px] leading-tight font-semibold tracking-tight text-[var(--op-text-1)] tabular-nums">
                  {vaultCount === null ? '未知' : (
                    <>
                      {aliases.length + vaultCount}{' '}
                      <span className="text-[11.5px] font-normal text-[var(--op-text-3)]">个</span>
                    </>
                  )}
                  <span className="ml-1 inline-block text-[11px] font-normal text-[var(--op-text-3)]">含自用</span>
                </div>
              </div>

              <div className="min-w-0">
                <div className="acct-metric-label">
                  <Clock aria-hidden="true" />最近同步
                </div>
                <div className="mt-1 text-[13.5px] leading-tight font-semibold text-[var(--op-text-1)] tabular-nums">
                  {formatShortTime(account.last_synced_at)}
                </div>
              </div>

              <div className="min-w-0">
                <div className="acct-metric-label">
                  {custom ? <Inbox aria-hidden="true" /> : <KeyRound aria-hidden="true" />}
                  {custom ? '收信通道' : 'Apple 会话'}
                </div>
                <div className="mt-1 text-[13px] leading-tight font-semibold text-[var(--op-text-1)]">
                  {custom ? (
                    <span className="block font-mono text-[12px] [overflow-wrap:anywhere]">
                      {account.imap_host || mailHost || 'Maddy IDLE'}
                    </span>
                  ) : (
                    <StatusDot
                      className="max-w-full [&>span:last-child]:truncate"
                      tone={appleAuthenticated ? 'ok' : 'muted'}
                      label={appleAuthenticated ? `已登录 · ${appleRegionLabel}` : '未登录'}
                    />
                  )}
                </div>
              </div>
            </div>

            <div
              className="grid grid-cols-3 gap-3 border-t border-[var(--op-border-subtle)] pt-3.5 [&_.acct-metric-label]:text-[var(--op-text-2)]"
              aria-label="本主号未读概览"
            >
              <div className="min-w-0">
                <div className="acct-metric-label"><Globe aria-hidden="true" />外部未读</div>
                <div className="mt-1 text-[18px] leading-tight font-semibold text-[var(--op-text-1)] tabular-nums sm:text-[20px]">
                  {externalUnread}{' '}
                  <span className="text-[11.5px] font-normal text-[var(--op-text-3)]">封</span>
                </div>
              </div>
              <div className="min-w-0">
                <div className="acct-metric-label"><Star aria-hidden="true" />自用未读</div>
                <div className="mt-1 text-[18px] leading-tight font-semibold text-[var(--op-text-1)] tabular-nums sm:text-[20px]">
                  {vaultAccountUnread === null ? (
                    '未知'
                  ) : vaultAccountUnread > 0 ? (
                    <Link
                      to={`/vault?account=${account.id}&unread=1`}
                      className="inline-flex items-center gap-0.5 text-[var(--op-accent)] underline-offset-2 hover:underline"
                      aria-label={`查看本主号自用未读（${vaultAccountUnread} 封）`}
                    >
                      {vaultAccountUnread}{' '}
                      <span className="text-[11.5px] font-normal text-[var(--op-text-3)]">封</span>
                      <ChevronRight className="size-3.5 shrink-0" strokeWidth={1.7} />
                    </Link>
                  ) : (
                    <>
                      0{' '}
                      <span className="text-[11.5px] font-normal text-[var(--op-text-3)]">封</span>
                    </>
                  )}
                </div>
              </div>
              <div className="min-w-0">
                <div className="acct-metric-label"><Mails aria-hidden="true" />未读合计</div>
                <div className="mt-1 text-[18px] leading-tight font-semibold text-[var(--op-text-1)] tabular-nums sm:text-[20px]">
                  {totalUnread === null ? (
                    '未知'
                  ) : (
                    <>
                      {totalUnread}{' '}
                      <span className="text-[11.5px] font-normal text-[var(--op-text-3)]">封</span>
                    </>
                  )}
                </div>
              </div>
            </div>

            {!custom && appleAuthenticated && appleSession?.apple_id ? (
              <div
                className="flex items-center justify-between gap-2 rounded-[8px] border px-2.5 py-1.5 text-[11.5px]"
                style={{
                  backgroundColor: 'var(--op-sheet)',
                  borderColor: 'var(--op-border-subtle)',
                }}
              >
                <span className="shrink-0 text-[var(--op-text-3)]">Apple 登录账号</span>
                <span
                  className="min-w-0 truncate font-mono font-medium text-[var(--op-text-1)]"
                  title={appleSession.apple_id}
                >
                  {appleSession.apple_id}
                </span>
              </div>
            ) : null}

            {!custom ? (
              <div
                className="flex flex-wrap items-center justify-between gap-2 border-t pt-3"
                style={{ borderColor: 'var(--op-border-subtle)' }}
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    className="h-7 bg-[var(--op-sheet)] text-[11.5px]"
                    onClick={openAppleDialog}
                  >
                    <KeyRound className="size-3" strokeWidth={1.7} />
                    Apple 登录 / 2FA
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    className="h-7 bg-[var(--op-sheet)] text-[11.5px]"
                    onClick={handleSyncAppleAliases}
                    disabled={syncingApple}
                  >
                    <RefreshCw
                      className={`size-3 ${syncingApple ? 'animate-spin' : ''}`}
                      strokeWidth={1.7}
                    />
                    同步隐私邮箱
                  </Button>
                  {appleAuthenticated ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="h-7 text-[11.5px] text-[var(--op-text-3)]"
                      onClick={() => setAppleLogoutOpen(true)}
                    >
                      <LogOut className="size-3" strokeWidth={1.7} />
                      退出
                    </Button>
                  ) : null}
                </div>
                {appleAuthenticated && appleSession?.expires_at ? (
                  <span className="text-[11px] text-[var(--op-text-3)] tabular-nums">
                    到期 {formatShortTime(appleSession.expires_at)}
                  </span>
                ) : null}
              </div>
            ) : (
              <div
                className="flex flex-wrap items-center justify-between gap-2 border-t pt-3"
                style={{ borderColor: 'var(--op-border-subtle)' }}
              >
                <SyncStatusBadge
                  enabled={account.enabled}
                  status={account.last_sync_status}
                  error={account.last_sync_error}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  className="h-7 bg-[var(--op-sheet)] text-[11.5px]"
                  onClick={() => setEditOpen(true)}
                >
                  <Pencil className="size-3" strokeWidth={1.7} />
                  编辑主号配置
                </Button>
              </div>
            )}
          </section>

          {/* Right 7 Cols: Elevated Engine Cabin */}
          <section className="op-card acct-engine-card xl:col-span-7">
            {!custom ? (
              <>
                <div className="space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h2 className="text-[14px] font-semibold tracking-[-0.01em] text-[var(--op-text-1)]">
                        自动创建邮箱
                      </h2>
                      <p className="mt-0.5 text-[11.5px] text-[var(--op-text-3)] tabular-nums">
                        {autoActive && autoCreation
                          ? `后台防限流队列 · 下次执行 ${formatShortTime(
                              autoCreation.next_run_at || autoCreation.planned_at
                            )}`
                          : autoLastSummary}
                      </p>
                    </div>
                    {autoStatus ? (
                      <StatusDot pill tone={autoStatus.tone} label={autoStatus.label} />
                    ) : null}
                  </div>

                  {autoActive && autoCreation ? (
                    <div className="space-y-2.5">
                      {autoTarget > 0 ? (
                        <div className="flex items-center gap-3">
                          <Progress
                            className="h-[5px] flex-1"
                            value={autoPct}
                            aria-label="自动创建隐私邮箱进度"
                          />
                          <span className="shrink-0 font-mono text-[12px] font-semibold text-[var(--op-text-1)] tabular-nums">
                            {autoPct}%
                          </span>
                        </div>
                      ) : null}

                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-[var(--op-text-3)] tabular-nums">
                        <span>
                          已完成{' '}
                          <strong className="font-semibold text-[var(--op-text-1)]">
                            {autoCompleted} / {autoTarget}
                          </strong>
                        </span>
                        {autoCreation.last_attempted_at ? (
                          <span>最近尝试 {formatShortTime(autoCreation.last_attempted_at)}</span>
                        ) : null}
                        {autoCreation.last_created_at ? (
                          <span>最近创建 {formatShortTime(autoCreation.last_created_at)}</span>
                        ) : null}
                        {autoCreation.planned_times?.length ? (
                          <span className="truncate">
                            计划：{autoCreation.planned_times.map((t) => formatShortTime(t)).join('、')}
                          </span>
                        ) : null}
                      </div>

                      {autoCreation.last_error ? (
                        <p className="mail-error-box">最近错误：{autoCreation.last_error}</p>
                      ) : null}
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <p className="text-[12px] leading-relaxed text-[var(--op-text-2)]">
                        当前没有自动创建任务。填写目标数量启动队列，或
                        <span className="sm:hidden">打开「主号更多操作」，选择「立即创建 1 个隐藏邮箱」。</span>
                        <span className="hidden sm:inline">点击顶栏「立即创建」。</span>
                      </p>
                      {autoCreation?.last_error ? (
                        <p className="mail-error-box">最近错误：{autoCreation.last_error}</p>
                      ) : null}
                    </div>
                  )}
                </div>

                <div
                  className="flex flex-wrap items-center justify-between gap-2.5 border-t pt-3"
                  style={{ borderColor: 'var(--op-border-subtle)' }}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <label
                      htmlFor="auto-target-count"
                      className="whitespace-nowrap text-[12px] font-medium text-[var(--op-text-2)]"
                    >
                      目标数量
                    </label>
                    <Input
                      id="auto-target-count"
                      type="number"
                      min={1}
                      max={1000}
                      value={autoTargetCount}
                      onChange={(e) => setAutoTargetCount(e.target.value)}
                      className="h-8 w-20 text-[12.5px] tabular-nums"
                    />
                    <Button
                      type="button"
                      size="sm"
                      className="h-8 px-3 text-[12.5px]"
                      onClick={() => handleAutoCreation(true)}
                      disabled={autoBusy || !account.enabled}
                    >
                      {autoBusy ? (
                        <RefreshCw className="size-3.5 animate-spin" strokeWidth={1.7} />
                      ) : (
                        <Plus className="size-3.5" strokeWidth={1.7} />
                      )}
                      {autoActive ? '更新任务' : '启动任务'}
                    </Button>
                    {autoActive ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-8 px-3 text-[12.5px]"
                        onClick={() => handleAutoCreation(false)}
                        disabled={autoBusy}
                      >
                        停止任务
                      </Button>
                    ) : null}
                  </div>

                  <span className="text-[11.5px] text-[var(--op-text-3)] tabular-nums">
                    {autoCreation?.last_created_at && autoTarget > 0 && autoCompleted >= autoTarget
                      ? `上次完成：${autoCompleted} / ${autoTarget}`
                      : autoCreation?.last_created_at
                        ? `最近创建：${formatShortTime(autoCreation.last_created_at)}`
                        : '范围 1–1000'}
                  </span>
                </div>
              </>
            ) : (
              <>
                <div className="space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h2 className="text-[14px] font-semibold tracking-[-0.01em] text-[var(--op-text-1)]">
                        批量生成邮箱
                      </h2>
                      <p className="mt-1 text-[12px] leading-relaxed text-[var(--op-text-2)] [overflow-wrap:anywhere]">
                        使用 8–12 位随机字母和数字作为前缀，后缀为 <span className="font-mono">@{suffix}</span>，不使用 iCloud 规则。
                      </p>
                    </div>
                    <StatusDot
                      pill
                      tone={account.enabled ? 'ok' : 'muted'}
                      label={account.enabled ? '自建规则就绪' : '主号已停用'}
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-3 border-y border-[var(--op-border-subtle)] py-3.5 sm:grid-cols-3">
                    <div className="min-w-0">
                      <div className="text-[11px] text-[var(--op-text-3)]">域名后缀</div>
                      <div className="mt-0.5 truncate font-mono text-[12.5px] font-semibold text-[var(--op-text-1)]">
                        @{suffix}
                      </div>
                    </div>
                    <div className="min-w-0">
                      <div className="text-[11px] text-[var(--op-text-3)]">中转收信</div>
                      <div className="mt-0.5 truncate font-mono text-[12.5px] font-semibold text-[var(--op-text-1)]">
                        {account.imap_host || mailHost || 'Maddy IDLE'}
                      </div>
                    </div>
                    <div className="min-w-0 max-sm:col-span-2">
                      <div className="text-[11px] text-[var(--op-text-3)]">自用收藏</div>
                      <div className="mt-0.5 text-[12.5px] font-semibold text-[var(--op-text-1)] tabular-nums">
                        {vaultCount === null ? '未知' : `${vaultCount} 个`}
                      </div>
                    </div>
                  </div>
                </div>

                <div
                  className="flex flex-wrap items-center justify-between gap-2.5 border-t pt-3"
                  style={{ borderColor: 'var(--op-border-subtle)' }}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <label
                      htmlFor="random-alias-count"
                      className="whitespace-nowrap text-[12px] font-medium text-[var(--op-text-2)]"
                    >
                      生成数量
                    </label>
                    <Input
                      id="random-alias-count"
                      type="number"
                      min={1}
                      max={1000}
                      value={randomCount}
                      onChange={(e) => setRandomCount(e.target.value)}
                      className="h-8 w-24 text-[12.5px] tabular-nums"
                    />
                    <Button
                      type="button"
                      size="sm"
                      className="h-8 px-3 text-[12.5px]"
                      onClick={handleRandomGenerate}
                      disabled={!account.enabled || randomBusy}
                    >
                      {randomBusy ? (
                        <RefreshCw className="size-3.5 animate-spin" strokeWidth={1.7} />
                      ) : (
                        <Plus className="size-3.5" strokeWidth={1.7} />
                      )}
                      生成邮箱
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-8 px-3 text-[12.5px]"
                      onClick={() => setCreateOpen(true)}
                    >
                      自定义前缀
                    </Button>
                  </div>
                  <span className="text-[11.5px] text-[var(--op-text-3)] tabular-nums">
                    单次 1–1000 个
                  </span>
                </div>
              </>
            )}
          </section>
        </div>

        {/* Bottom Single Clean .op-card Bearing the Account's Aliases Worksheet */}
        <section className="op-card overflow-hidden">
          <div className="op-toolbar-strip space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-[14px] font-semibold tracking-[-0.01em] text-[var(--op-text-1)]">
                  外部邮箱（不含自用）
                </h2>
                <span className="op-count-badge">{aliases.length}</span>
                {hasQuery ? (
                  <span className="text-[11.5px] text-[var(--op-text-3)] tabular-nums">
                    找到 {filtered.length} 个
                  </span>
                ) : null}
                {groups.length > 1 ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="h-6 px-2 text-[11.5px] text-[var(--op-text-2)]"
                    onClick={() =>
                      setOpenGroupKeys(
                        allGroupsOpen ? new Set() : new Set(groups.map((g) => g.key))
                      )
                    }
                  >
                    {allGroupsOpen ? '全部折叠' : '全部展开'}
                  </Button>
                ) : null}
              </div>

              <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                <div className="mail-search min-w-[200px] flex-1 sm:w-64 sm:flex-initial">
                  <Search className="mail-search-icon" strokeWidth={1.7} />
                  <Input
                    id="account-alias-search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="搜索外部邮箱地址或标签…"
                    aria-label="搜索本主号的外部邮箱地址或标签"
                    className="mail-search-input"
                  />
                  {query ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className="mail-search-clear"
                      onClick={clearSearch}
                      aria-label="清空搜索"
                    >
                      <X className="size-3.5" strokeWidth={1.7} />
                    </Button>
                  ) : null}
                </div>

                {filtered.length > 0 ? (
                  <label className="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-[7px] border border-[var(--op-border)] bg-[var(--op-sheet)] px-2.5 py-1.5 text-[12px] text-[var(--op-text-2)] select-none">
                    <Checkbox
                      checked={
                        allFilteredSelected ? true : someFilteredSelected ? 'indeterminate' : false
                      }
                      onCheckedChange={(v) =>
                        setSelectedIds(
                          v === true ? new Set(filtered.map((x) => x.id)) : new Set()
                        )
                      }
                      aria-label={selectLabel}
                      disabled={batchBusy}
                    />
                    <span className="whitespace-nowrap">
                      {selectLabel}
                    </span>
                  </label>
                ) : null}
              </div>
            </div>

            {batchProgress ? (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2 text-[11.5px] tabular-nums">
                  <span className="text-[var(--op-text-2)]">
                    {batchProgress.label} {batchProgress.completed} / {batchProgress.total}
                  </span>
                  <span className="font-semibold text-[var(--op-text-1)]">{batchPct}%</span>
                </div>
                <Progress className="h-[5px]" value={batchPct} aria-label={batchProgress.label} />
              </div>
            ) : null}
          </div>

          {/* Seamless Inline Batch Action Bar */}
          {selectedIds.size > 0 ? (
            <div className="mail-batch-bar" role="region" aria-label="批量操作">
              <div className="mail-batch-bar__left">
                <span className="mail-batch-bar__info" role="status">已选 {selectedItems.length} 个{collapsedCount > 0 ? `，含折叠组 ${collapsedCount} 个` : ''}</span>
                <Button type="button" variant="ghost" size="xs" onClick={revealSelected}>查看已选</Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => setSelectedIds(new Set())}
                  disabled={batchBusy}
                >
                  取消选择
                </Button>
              </div>
              <div className="mail-batch-bar__actions" key={selectionKey}>
                <InlineCopyButton
                  variant="outline"
                  className="tabular-nums"
                  resolveValue={() => prepareBatchLinks('otp')}
                  onBusyChange={setBatchBusy}
                  label={`复制取码 (${selectedIds.size})`}
                  text={`复制取码 (${selectedIds.size})`}
                  disabled={batchBusy}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  className="tabular-nums"
                  onClick={() => prepareBatchLinks('otp', true)}
                  disabled={batchBusy}
                >
                  <Download className="size-3.5" strokeWidth={1.7} />
                  导出 TXT
                </Button>
                <InlineCopyButton
                  variant="outline"
                  className="tabular-nums"
                  resolveValue={() => prepareBatchLinks('view')}
                  onBusyChange={setBatchBusy}
                  label={`复制查看链接 (${selectedIds.size})`}
                  text={`复制查看链接 (${selectedIds.size})`}
                  disabled={batchBusy}
                />
                {imapEligible.length > 0 ? (
                  <InlineCopyButton
                    variant="outline"
                    className="tabular-nums"
                    resolveValue={getBatchImapValue}
                    onBusyChange={setBatchBusy}
                    label={`复制 IMAP (${imapEligible.length})`}
                    text={`复制 IMAP (${imapEligible.length})`}
                    disabled={batchBusy}
                  />
                ) : null}
                <Button
                  type="button"
                  variant="destructive"
                  size="xs"
                  className="tabular-nums"
                  onClick={() => setBatchDeleteOpen(true)}
                  disabled={batchBusy}
                >
                  <Trash2 className="size-3.5" strokeWidth={1.7} />
                  删除选中 ({selectedIds.size})
                </Button>
              </div>
            </div>
          ) : null}

          {/* Date-Grouped Collapsible Table Directories Inside Single Card */}
          <div id="alias-date-directories">
            {filtered.length === 0 ? (
              <div className="flex flex-col items-center gap-3 px-4 py-10 text-center sm:py-12">
                <span className="grid size-12 place-items-center rounded-[14px] border border-[var(--op-border)] bg-[var(--op-recessed)] text-[var(--op-text-2)]" aria-hidden="true">
                  {hasQuery ? <Search className="size-5" /> : <MailOpen className="size-6" strokeWidth={1.65} />}
                </span>
                <div className="space-y-1">
                  <h3 className="text-sm font-semibold text-[var(--op-text-1)]">
                    {hasQuery ? '未找到匹配的邮箱' : '当前主号暂无外部邮箱'}
                  </h3>
                  <p className="text-xs leading-relaxed text-[var(--op-text-2)]">
                    {hasQuery
                      ? '试试其他邮箱地址或标签，或清空搜索查看全部外部邮箱。'
                      : custom
                        ? '可自定义邮箱前缀，也可以一次生成多个随机地址。'
                        : '新建外部邮箱后，可在这里按日期查看和管理。'}
                  </p>
                </div>
                {hasQuery ? (
                  <Button type="button" variant="outline" size="sm" onClick={clearSearch}>
                    清空搜索
                  </Button>
                ) : (
                  <div className="flex flex-wrap justify-center gap-2">
                    <Button type="button" size="sm" onClick={() => setCreateOpen(true)}>
                      <Plus aria-hidden="true" />新建邮箱
                    </Button>
                    {custom && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={!account.enabled || randomBusy}
                        onClick={() => document.getElementById('random-alias-count')?.focus()}
                      >
                        <Mails aria-hidden="true" />批量生成
                      </Button>
                    )}
                  </div>
                )}
              </div>
            ) : (
              groups.map((group, groupIdx) => {
                const open = openGroupKeys.has(group.key);
                const groupChecked = groupSelectionState(group.items);
                return (
                  <div
                    key={group.key}
                    className={groupIdx > 0 ? 'border-t' : undefined}
                    style={groupIdx > 0 ? { borderColor: 'var(--op-border-subtle)' } : undefined}
                  >
                    <div className="acct-group-head">
                      <Button
                        type="button"
                        variant="ghost"
                        aria-expanded={open}
                        aria-controls={`alias-date-group-${group.key}`}
                        onClick={() => toggleGroup(group.key)}
                        className="h-auto min-w-0 flex-1 justify-start gap-2 px-0.5 py-0.5 text-left hover:bg-transparent"
                      >
                        {open ? (
                          <ChevronDown
                            className="size-4 shrink-0 text-[var(--op-text-3)]"
                            strokeWidth={1.7}
                          />
                        ) : (
                          <ChevronRight
                            className="size-4 shrink-0 text-[var(--op-text-3)]"
                            strokeWidth={1.7}
                          />
                        )}
                        <Calendar
                          className="size-3.5 shrink-0 text-[var(--op-text-3)]"
                          strokeWidth={1.7}
                        />
                        <span className="truncate text-[13px] font-semibold text-[var(--op-text-1)]">
                          {group.label}
                        </span>
                        <span className="op-count-badge">{group.items.length} 个</span>
                      </Button>

                      <label className="flex shrink-0 cursor-pointer items-center gap-2 text-[12px] text-[var(--op-text-3)] select-none">
                        <Checkbox
                          checked={groupChecked}
                          disabled={batchBusy}
                          onCheckedChange={(v) => toggleGroupSelection(group.items, v === true)}
                          aria-label={`全选 ${group.label}`}
                        />
                        <span>全选此日期</span>
                      </label>
                    </div>

                    <div
                      id={`alias-date-group-${group.key}`}
                      hidden={!open}
                      className="border-t"
                      style={{ borderColor: 'var(--op-border-subtle)' }}
                    >
                      {open ? (
                        <Table className="mail-table">
                          <TableHeader>
                            <TableRow>
                              <TableHead className="mail-col-check w-11 pl-4 sm:pl-5">
                                <span className="sr-only">选择</span>
                              </TableHead>
                              <TableHead className="mail-col-address">隐私邮箱</TableHead>
                              <TableHead className="mail-col-note">邮箱标签</TableHead>
                              <TableHead className="mail-col-latest">最新来信</TableHead>
                              <TableHead className="mail-col-status">同步状态</TableHead>
                              <TableHead className="mail-col-enabled w-16">启用</TableHead>
                              <TableHead className="mail-col-actions pr-4 text-right sm:pr-5">
                                操作
                              </TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {group.items.map((item) => {
                              const unread = unreadMap[item.address.toLowerCase()]?.unread || 0;
                              const checked = selectedIds.has(item.id);
                              const imapReady = hasImapCredentials(item);
                              const legacyReady = hasLegacyDirectLink(item);
                              return (
                                <TableRow
                                  key={item.id}
                                  tabIndex={0}
                                  aria-label={`邮箱 ${item.address}`}
                                  onKeyDown={(event) => {
                                    if (event.target !== event.currentTarget || event.nativeEvent.isComposing ||
                                      event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
                                    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                                      event.preventDefault();
                                      const rows = Array.from(document.querySelectorAll<HTMLElement>('#alias-date-directories tr[tabindex]'));
                                      rows[rows.indexOf(event.currentTarget) + (event.key === 'ArrowDown' ? 1 : -1)]?.focus();
                                    } else if (!event.repeat && event.key === 'Enter') {
                                      openInbox(item.address, false);
                                    } else if (!event.repeat && event.key.toLowerCase() === 'c') {
                                      void copyWithFeedback(item.address, '邮箱地址已复制');
                                    }
                                  }}
                                  data-state={checked ? 'selected' : undefined}
                                  data-unread={unread > 0 ? 'true' : undefined}
                                >
                                  <TableCell className="mail-col-check pl-4 sm:pl-5">
                                    <label className="-mx-2 flex min-h-9 cursor-pointer items-center px-2">
                                      <Checkbox
                                        disabled={batchBusy}
                                        checked={checked}
                                        onCheckedChange={(v) => toggleOne(item.id, v === true)}
                                        aria-label={`选择 ${item.address}`}
                                      />
                                    </label>
                                  </TableCell>
                                  <TableCell className="mail-col-address">
                                    <div className="mail-address-cell flex min-w-0 flex-col">
                                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                        <Tooltip>
                                          <TooltipTrigger asChild>
                                            <Button
                                              type="button"
                                              variant="link"
                                              size="xs"
                                              className="h-auto max-w-full justify-start px-0.5 py-0 text-left text-[12.5px] leading-snug font-semibold text-[var(--op-text-1)]"
                                              style={{ fontFamily: 'var(--ds-font-mono)' }}
                                              onClick={() =>
                                                copyWithFeedback(item.address, '邮箱地址已复制')
                                              }
                                            >
                                              <span className="truncate">{item.address}</span>
                                            </Button>
                                          </TooltipTrigger>
                                          <TooltipContent className="max-w-[320px] break-all">
                                            <span className="block">{item.address}</span>
                                            <span className="block text-[length:var(--ds-font-xs)] opacity-70">
                                              点击复制
                                            </span>
                                          </TooltipContent>
                                        </Tooltip>
                                        {unread > 0 ? (
                                          <span className="op-unread-pill">
                                            {unread > 99 ? '99+' : unread} 封未读
                                          </span>
                                        ) : null}
                                      </div>
                                      {item.label ? (
                                        <span className="mt-0.5 truncate px-0.5 text-[11.5px] text-[var(--op-text-3)] lg:hidden">
                                          {item.label}
                                        </span>
                                      ) : null}
                                    </div>
                                  </TableCell>
                                  <TableCell className="mail-col-note max-w-[200px]">
                                    <button
                                      type="button"
                                      onClick={() => setLabelTarget(item)}
                                      className="group inline-flex max-w-full items-center gap-1.5 rounded-[6px] px-1.5 py-1 text-left text-[12px] text-[var(--op-text-2)] transition-colors hover:bg-[var(--op-hover)] hover:text-[var(--op-text-1)]"
                                    >
                                      <span className="truncate">
                                        {item.label || (
                                          <span className="text-[var(--op-text-3)]">添加标签</span>
                                        )}
                                      </span>
                                      <Pencil
                                        className="size-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-70"
                                        strokeWidth={1.7}
                                      />
                                    </button>
                                  </TableCell>
                                  <TableCell className="mail-col-latest mail-col-time">
                                    {formatShortTime(item.latest_received_at)}
                                  </TableCell>
                                  <TableCell className="mail-col-status">
                                    <SyncStatusBadge
                                      enabled={item.enabled}
                                      status={item.last_sync_status}
                                      error={item.last_sync_error}
                                    />
                                  </TableCell>
                                  <TableCell className="mail-col-enabled">
                                    <Switch
                                      checked={item.enabled}
                                      onCheckedChange={() => handleToggleEnabled(item)}
                                      aria-label={`${item.enabled ? '停用' : '启用'} ${item.address}`}
                                    />
                                  </TableCell>
                                  <TableCell className="mail-col-actions pr-4 sm:pr-5">
                                    <div className="mail-actions">
                                      <Tooltip>
                                        <TooltipTrigger asChild>
                                          <Button
                                            type="button"
                                            variant="outline"
                                            size="xs"
                                            className="mail-read-action h-9 gap-1 px-2 text-[11.5px] sm:h-[26px]"
                                            onClick={() => openInbox(item.address, false)}
                                            aria-label={
                                              unread > 0
                                                ? `查看邮件（${unread} 封未读）`
                                                : '查看邮件'
                                            }
                                          >
                                            <MailOpen className="size-3" strokeWidth={1.75} />
                                            <span>读信</span>
                                          </Button>
                                        </TooltipTrigger>
                                        <TooltipContent>
                                          {unread > 0
                                            ? `查看邮件（${unread} 封未读）`
                                            : '查看邮件'}
                                        </TooltipContent>
                                      </Tooltip>
                                      <Button
                                        type="button"
                                        variant="outline"
                                        size="xs"
                                        className="h-9 gap-1 px-2 text-[11.5px] sm:hidden"
                                        aria-label="复制邮箱地址"
                                        onClick={() => void copyWithFeedback(item.address, '邮箱地址已复制')}
                                      >
                                        <Copy className="size-3" />复制
                                      </Button>
                                      <InlineCopyButton
                                        variant="outline"
                                        className="mail-action-wide h-[26px] gap-1 px-2 text-[11.5px]"
                                        resolveValue={() => getLinkCopyValue(item, 'otp')}
                                        label="复制取码"
                                        text="取码"
                                      />
                                      <InlineCopyButton
                                        variant="outline"
                                        className="mail-action-wide h-[26px] gap-1 px-2 text-[11.5px]"
                                        resolveValue={() => getLinkCopyValue(item, 'view')}
                                        label="复制查看链接"
                                        text="查看链接"
                                      />
                                      {imapReady ? (
                                        <InlineCopyButton
                                          variant="outline"
                                          className="hidden h-[26px] gap-1 px-2 text-[11.5px] min-[1440px]:inline-flex"
                                          resolveValue={async () => formatImapExportLine(item)}
                                          label="复制 IMAP 格式"
                                          text="IMAP"
                                        />
                                      ) : null}
                                      <Button
                                        type="button"
                                        variant="outline"
                                        size="xs"
                                        className="mail-action-wide h-[26px] px-2 text-[11.5px]"
                                        onClick={() => setVaultTarget(item)}
                                      >
                                        转自用
                                      </Button>
                                      <DropdownMenu>
                                        <DropdownMenuTrigger asChild>
                                          <Button
                                            type="button"
                                            variant="ghost"
                                            size="icon-xs"
                                            className="size-9 sm:size-[26px]"
                                            aria-label={`更多操作 · ${item.address}`}
                                          >
                                            <MoreHorizontal
                                              className="size-3.5"
                                              strokeWidth={1.7}
                                            />
                                          </Button>
                                        </DropdownMenuTrigger>
                                        <DropdownMenuContent align="end" className="w-48">
                                          <DropdownMenuItem onClick={() => copyMenuLink(item, 'otp')}>
                                            <Copy className="size-3.5" strokeWidth={1.7} />
                                            复制取码
                                          </DropdownMenuItem>
                                          <DropdownMenuItem onClick={() => copyMenuLink(item, 'view')}>
                                            <Link2 className="size-3.5" strokeWidth={1.7} />
                                            复制查看链接
                                          </DropdownMenuItem>
                                          <DropdownMenuItem onClick={() => setVaultTarget(item)}>
                                            <Star className="size-3.5" strokeWidth={1.7} />
                                            移入自用收藏
                                          </DropdownMenuItem>
                                          <DropdownMenuSeparator />
                                          {imapReady ? (
                                            <DropdownMenuItem
                                              onClick={() =>
                                                copyWithFeedback(
                                                  formatImapExportLine(item),
                                                  '已复制 IMAP 格式'
                                                )
                                              }
                                            >
                                              <KeyRound className="size-3.5" strokeWidth={1.7} />
                                              复制 IMAP 格式
                                            </DropdownMenuItem>
                                          ) : null}
                                          {legacyReady ? (
                                            <DropdownMenuItem
                                              onClick={() =>
                                                copyWithFeedback(
                                                  formatLegacyDirectLink(item),
                                                  '已复制旧直达链接'
                                                )
                                              }
                                            >
                                              <Link2 className="size-3.5" strokeWidth={1.7} />
                                              复制旧直达链接
                                            </DropdownMenuItem>
                                          ) : null}
                                          <DropdownMenuItem onClick={() => setLabelTarget(item)}>
                                            <Pencil className="size-3.5" strokeWidth={1.7} />
                                            编辑邮箱标签
                                          </DropdownMenuItem>
                                          <DropdownMenuCheckboxItem
                                            checked={item.enabled}
                                            onCheckedChange={() => handleToggleEnabled(item)}
                                          >
                                            启用邮箱
                                          </DropdownMenuCheckboxItem>
                                          <DropdownMenuSeparator />
                                          <DropdownMenuItem
                                            onSelect={() => handleRotate(item, 'key')}
                                          >
                                            <KeyRound className="size-3.5" strokeWidth={1.7} />
                                            轮换 API Key
                                          </DropdownMenuItem>
                                          <DropdownMenuItem
                                            onSelect={() => handleRotate(item, 'credentials')}
                                          >
                                            轮换整套凭证
                                          </DropdownMenuItem>
                                          <DropdownMenuSeparator />
                                          <DropdownMenuItem
                                            variant="destructive"
                                            onClick={() => setDeleteAliasTarget(item)}
                                          >
                                            <Trash2 className="size-3.5" strokeWidth={1.7} />
                                            永久删除
                                          </DropdownMenuItem>
                                        </DropdownMenuContent>
                                      </DropdownMenu>
                                    </div>
                                  </TableCell>
                                </TableRow>
                              );
                            })}
                          </TableBody>
                        </Table>
                      ) : null}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>

        <AccountModal
          open={editOpen}
          editing={account}
          onOpenChange={setEditOpen}
          onSuccess={() => loadDetail(true)}
        />

        <AliasCreateModal
          open={createOpen}
          accounts={singleAccountList}
          fixedAccountId={account.id}
          onOpenChange={setCreateOpen}
          onSuccess={() => loadDetail(true)}
        />

        {rotation && (
          <RotateCredentialDialog
            target={rotation}
            onClose={() => setRotation(null)}
            onRotated={() => loadDetail(true)}
          />
        )}

        <NoteModal
          open={Boolean(vaultTarget)}
          onOpenChange={(o) => !o && setVaultTarget(null)}
          title="移入自用收藏"
          address={vaultTarget?.address || ''}
          confirmLabel="确认移入"
          onSubmit={handleVaultAdd}
        />

        <NoteModal
          open={Boolean(labelTarget)}
          onOpenChange={(o) => !o && setLabelTarget(null)}
          title="编辑邮箱标签"
          fieldLabel="邮箱标签（可选）"
          placeholder="例如：项目通知"
          address={labelTarget?.address || ''}
          initialNote={labelTarget?.label || ''}
          description="标签用于识别外部邮箱，留空可清除。"
          confirmLabel="保存"
          onSubmit={handleLabelSave}
        />

        <ConfirmDialog
          open={deleteAccountOpen}
          onOpenChange={setDeleteAccountOpen}
          title="删除主号"
          description={`确定删除 ${formatAccountDisplay(account)} 及其全部外部数据吗？\n若该主号下有「自用收藏」邮箱，系统会自动拦截。`}
          confirmLabel="删除主号"
          destructive
          onConfirm={handleDeleteAccount}
        />

        <ConfirmDialog
          open={Boolean(deleteAliasTarget)}
          onOpenChange={(o) => !o && setDeleteAliasTarget(null)}
          title="删除隐私邮箱"
          description={`确定永久删除 ${deleteAliasTarget?.address || ''} 吗？`}
          confirmLabel="删除"
          destructive
          onConfirm={handleDeleteAlias}
        />

        <ConfirmDialog
          open={batchDeleteOpen && selectedItems.length > 0}
          onOpenChange={setBatchDeleteOpen}
          title={`批量删除 ${selectedItems.length} 个外部邮箱`}
          description={`主号：${formatAccountDisplay(account)}\n将永久删除${hasQuery ? '搜索结果中' : '本主号下'}选中的 ${selectedItems.length} 个外部邮箱及邮件记录，其中折叠组内有 ${collapsedCount} 个。操作不可恢复。`}
          confirmLabel="确认删除"
          destructive
          loading={batchBusy}
          onConfirm={handleBatchDelete}
        />

        <ConfirmDialog
          open={appleLogoutOpen}
          onOpenChange={setAppleLogoutOpen}
          title="退出 Apple 登录"
          description={`确定退出当前 Apple 隐藏邮箱管理会话吗？\n${appleSession?.apple_id || account.email}`}
          confirmLabel="退出登录"
          destructive
          onConfirm={handleAppleLogout}
        />

        <MaddyRelayModal
          open={maddyOpen}
          accountId={account.id}
          accountEmail={account.email}
          onOpenChange={setMaddyOpen}
          onBound={() => {
            refreshMailHost();
            loadDetail(true);
          }}
        />

        <Dialog
          open={appleOpen}
          onOpenChange={(open) => {
            if (open) openAppleDialog();
            else closeAppleDialog();
          }}
        >
          <DialogContent className="sm:max-w-[440px]">
            <DialogHeader>
              <DialogTitle>
                {appleStep === 'password' ? '登录 Apple 账户' : '输入双重认证验证码'}
              </DialogTitle>
              <DialogDescription>
                {appleStep === 'password'
                  ? `为 ${account.email} 建立 Apple 隐藏邮箱管理会话。`
                  : `请输入发送到受信任设备的 6 位验证码（${appleId || appleSession?.apple_id || account.email}）。`}
              </DialogDescription>
            </DialogHeader>
            <form onSubmit={handleAppleSubmit} className="space-y-3">
              {appleStep === 'password' ? (
                <>
                  <div className="space-y-1.5">
                    <label
                      htmlFor="apple-id"
                      className="text-xs font-medium text-[var(--op-text-2)]"
                    >
                      Apple ID
                    </label>
                    <Input
                      id="apple-id"
                      disabled={appleBusy}
                      value={appleId}
                      onChange={(e) => setAppleId(e.target.value)}
                      placeholder="name@example.com"
                      autoComplete="username"
                      style={{ fontFamily: 'var(--ds-font-prose)' }}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <span className="text-xs font-medium text-[var(--op-text-2)]">
                      Apple 服务区域
                    </span>
                    <div>
                      <JellyRadio
                        compact
                        ariaLabel="Apple 服务区域"
                        disabled={appleBusy}
                        value={appleRegion}
                        onChange={(v: string | number) =>
                          setAppleRegion(v === 'cn' ? 'cn' : 'global')
                        }
                        items={[
                          { value: 'global', label: '全球' },
                          { value: 'cn', label: '中国大陆' },
                        ]}
                      />
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <label
                      htmlFor="apple-id-password"
                      className="text-xs font-medium text-[var(--op-text-2)]"
                    >
                      Apple 账户密码
                    </label>
                    <Input
                      id="apple-id-password"
                      disabled={appleBusy}
                      type="password"
                      value={applePassword}
                      onChange={(e) => setApplePassword(e.target.value)}
                      placeholder="请输入 Apple ID 密码"
                      autoComplete="current-password"
                    />
                  </div>
                </>
              ) : (
                <div className="space-y-1.5">
                  <label
                    htmlFor="apple-2fa-code"
                    className="text-xs font-medium text-[var(--op-text-2)]"
                  >
                    6 位双重认证验证码
                  </label>
                  <Input
                    id="apple-2fa-code"
                    disabled={appleBusy}
                    value={appleCode}
                    onChange={(e) => setAppleCode(e.target.value)}
                    placeholder="6 位验证码"
                    maxLength={8}
                    className="tabular-nums"
                    autoFocus
                  />
                </div>
              )}
              <DialogFooter>
                {appleStep === 'verify' ? (
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => {
                      setAppleStep('password');
                      setAppleCode('');
                    }}
                    disabled={appleBusy}
                  >
                    返回上一步
                  </Button>
                ) : null}
                <Button type="button" variant="outline" onClick={closeAppleDialog}>
                  取消
                </Button>
                <Button type="submit" disabled={appleBusy}>
                  {appleStep === 'password' ? '下一步' : '提交验证'}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </div>
    </>
  );
}
