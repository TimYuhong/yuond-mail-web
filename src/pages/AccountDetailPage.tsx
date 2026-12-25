import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  Calendar,
  ChevronDown,
  ChevronRight,
  Copy,
  KeyRound,
  Link2,
  LogOut,
  MailOpen,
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
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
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
import { SectionCardHeading } from '@/design-system/patterns';
import { AccountModal } from '../components/AccountModal';
import { AliasCreateModal } from '../components/AliasCreateModal';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { MaddyRelayModal } from '../components/MaddyRelayModal';
import {
  EmailAddressCell,
  StatusPill,
  SyncStatusBadge,
  UnreadBadge,
} from '../components/MailBadges';
import { NoteModal } from '../components/NoteModal';
import { useAuth } from '../context/AuthContext';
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

function autoCreationBadge(info: AutoCreationInfo): {
  label: string;
  tone: 'success' | 'warning' | 'neutral' | 'blue';
} {
  const state = (info.task_state || info.status || '').toLowerCase();
  if (!isAutoCreationActive(info)) {
    return { label: '无进行中任务', tone: 'neutral' };
  }
  if (state.includes('paus')) return { label: '已暂停', tone: 'warning' };
  return { label: '进行中', tone: 'success' };
}

export function AccountDetailPage() {
  const { id } = useParams();
  const rawId = (id || '').trim();
  const validId = /^\d+$/.test(rawId) ? Number(rawId) : 0;
  if (!Number.isSafeInteger(validId) || validId <= 0) {
    return (
      <Card className="space-y-3 p-4 text-center sm:p-5">
        <p className="text-sm" style={{ color: 'var(--ds-text-muted)' }}>
          未找到该主号
        </p>
        <Button variant="outline" size="sm" asChild>
          <Link to="/accounts">返回主号列表</Link>
        </Button>
      </Card>
    );
  }
  return <AccountDetailContent key={validId} accountId={validId} />;
}

function AccountDetailContent({ accountId }: { accountId: number }) {
  const navigate = useNavigate();
  const { openInbox, copyWithFeedback, unreadMap, refreshUnread } = useAuth();

  const [account, setAccount] = useState<Account | null>(null);
  const [aliases, setAliases] = useState<AliasItem[]>([]);
  const [appleSession, setAppleSession] = useState<AppleSessionInfo | null>(null);
  const [autoCreation, setAutoCreation] = useState<AutoCreationInfo | null>(null);
  const [vaultCount, setVaultCount] = useState(0);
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

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (syncTimerRef.current) {
        window.clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    let active = true;
    api
      .listDomains()
      .then((res) => {
        if (active) setMailHost(res.mail_host || '');
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (createNowCooldown <= 0) return;
    const timer = window.setInterval(() => {
      setCreateNowCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [createNowCooldown > 0]);

  const loadDetail = useCallback(
    async (silent = false) => {
      if (!accountId) return;
      const seq = ++reqSeqRef.current;
      if (!silent) setLoading(true);
      try {
        const [res, vaultRes] = await Promise.all([
          api.getAccountDetail(accountId),
          api.listVault({ accountId }).catch(() => null),
        ]);
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        setAccount(res.account);
        setAliases(res.aliases);
        setAppleSession(res.apple_session || null);
        setAutoCreation(res.auto_creation || null);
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
        if (vaultRes) {
          setVaultCount(
            typeof vaultRes.account_vault_count === 'number'
              ? vaultRes.account_vault_count
              : vaultRes.items.length
          );
        }
      } catch (err) {
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        if (!silent) toast.error(err instanceof Error ? err.message : '加载主号详情失败');
      } finally {
        if (mountedRef.current && seq === reqSeqRef.current) setLoading(false);
      }
    },
    [accountId]
  );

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
  const imapEligible = useMemo(() => selectedItems.filter(hasImapCredentials), [selectedItems]);

  const custom = isCustomAccount(account);
  const singleAccountList = useMemo(() => (account ? [account] : []), [account]);
  const maddyConnected = Boolean(
    account?.imap_host &&
      mailHost &&
      account.imap_host.trim().toLowerCase() === mailHost.trim().toLowerCase()
  );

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
    setAppleOpen(false);
    setApplePassword('');
    setAppleCode('');
  };

  const openAppleDialog = () => {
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
    if (!account) return;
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
        setAppleFlow(res.flow || '');
        if (res.challenge_id || res.status === 'verification_required' || res.status === '2fa_required') {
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
        toast.success('Apple 双重认证成功');
        closeAppleDialog();
        loadDetail(true);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Apple 认证失败');
    } finally {
      setAppleBusy(false);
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
      navigate('/accounts');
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

  const handleCopyOtp = async (item: AliasItem) => {
    try {
      const link = await api.getViewLink(item.address);
      const shortOtpUrl = link.short_code ? link.short_otp_url : '';
      const otpUrl = shortOtpUrl || resolveAbsoluteUrl(item.otp_url_path);
      if (!otpUrl) {
        toast.error('未获取到取码链接');
        return;
      }
      await copyWithFeedback(`${item.address}----${otpUrl}`, '已复制取码短链');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '获取失败');
    }
  };

  const handleCopyView = async (item: AliasItem) => {
    try {
      const link = await api.getViewLink(item.address);
      await copyWithFeedback(link.short_view_url, '已复制 view 链接');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '获取失败');
    }
  };

  const handleVaultAdd = async (note: string) => {
    if (!vaultTarget) return;
    await api.addToVault(vaultTarget.address, note);
    toast.success('已移入自用收藏');
    setVaultTarget(null);
    refreshUnread();
    loadDetail(true);
  };

  const handleLabelSave = async (label: string) => {
    if (!labelTarget) return;
    await api.patchAlias(labelTarget.id, { label });
    toast.success('备注标签已更新');
    setLabelTarget(null);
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

  const handleRotate = async (item: AliasItem, mode: 'key' | 'credentials') => {
    try {
      await api.rotateAliasCredential(item.id, mode);
      toast.success(mode === 'credentials' ? '已轮换整套凭证' : '已轮换 API Key');
      loadDetail(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '轮换失败');
    }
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

  const handleBatchCopy = async (kind: 'otp' | 'view', exportFile = false) => {
    const targets = selectedItems;
    if (targets.length === 0) {
      toast.info('请先选择邮箱');
      return;
    }
    setBatchBusy(true);
    try {
      const label = exportFile
        ? '正在导出 TXT'
        : kind === 'otp'
          ? '正在批量复制取码'
          : '正在批量复制 view';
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
        return;
      }
      if (exportFile) {
        downloadTextFile(
          `yuond-mail-${kind}-${new Date().toISOString().slice(0, 10)}.txt`,
          lines.join('\n')
        );
        toast.success(`已导出 ${lines.length} 条${skippedNote}`);
      } else {
        await copyWithFeedback(
          lines.join('\n'),
          `已复制 ${lines.length} 条${kind === 'otp' ? '取码' : ' view'}${skippedNote}`
        );
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '批量获取短链失败');
    } finally {
      setBatchBusy(false);
      setBatchProgress(null);
    }
  };

  const handleBatchCopyImap = async () => {
    if (imapEligible.length === 0) {
      toast.info('所选邮箱没有完整 IMAP 凭证');
      return;
    }
    const lines = imapEligible.map(formatImapExportLine);
    await copyWithFeedback(lines.join('\n'), `已复制 ${lines.length} 条 IMAP 凭证`);
  };

  const handleBatchDelete = async () => {
    const ids = Array.from(selectedIds);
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

  if (loading && !account) {
    return (
      <Card className="space-y-3 p-4 sm:p-5">
        <Skeleton className="h-6 w-48" />
        <Skeleton className="h-24 w-full" />
      </Card>
    );
  }

  if (!account) {
    return (
      <Card className="space-y-3 p-4 text-center sm:p-5">
        <p className="text-sm" style={{ color: 'var(--ds-text-muted)' }}>
          未找到该主号
        </p>
        <Button variant="outline" size="sm" asChild>
          <Link to="/accounts">返回主号列表</Link>
        </Button>
      </Card>
    );
  }

  const headerActions = [
    { id: 'edit', label: '编辑主号', onSelect: () => setEditOpen(true) },
    ...(!custom
      ? [
          {
            id: 'apple-auth',
            label: 'Apple 登录 / 2FA',
            onSelect: openAppleDialog,
            separatorBefore: true,
          },
          {
            id: 'apple-sync',
            label: syncingApple ? '同步中…' : '拉取隐藏邮箱',
            onSelect: handleSyncAppleAliases,
          },
          ...(appleAuthenticated
            ? [
                {
                  id: 'apple-logout',
                  label: '退出 Apple 登录',
                  onSelect: () => setAppleLogoutOpen(true),
                },
              ]
            : []),
        ]
      : []),
    {
      id: 'delete',
      label: '删除主号',
      onSelect: () => setDeleteAccountOpen(true),
      separatorBefore: true,
    },
  ];

  const suffix =
    (account.email_suffix || account.email?.replace(/^custom@/, '') || '').replace(/^@/, '') ||
    '<suffix>';
  const autoBadge = autoCreation ? autoCreationBadge(autoCreation) : null;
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
  const batchPct =
    batchProgress && batchProgress.total > 0
      ? Math.round((batchProgress.completed / batchProgress.total) * 100)
      : 0;

  const showAutoCard = Boolean(!custom && autoCreation && autoBadge);

  return (
    <BlurFade duration={0.3} offset={4} blur="3px" className="space-y-4">
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        <Card
          className={`flex flex-col justify-between p-4 sm:p-5 ${
            custom
              ? 'xl:col-span-7'
              : showAutoCard
                ? 'xl:col-span-5'
                : 'xl:col-span-12'
          }`}
        >
          <div>
            <SectionCardHeading
              className="ds-tabular-badge ds-heading-safe"
              title={formatAccountDisplay(account)}
              subtitle={`${custom ? '自建域名' : 'iCloud'} · 外部 ${account.alias_count} 个 · 上次同步 ${formatShortTime(account.last_synced_at)}`}
              menuLabel="主号操作"
              actions={headerActions}
              rightSlot={
                <Button type="button" size="sm" onClick={() => setCreateOpen(true)}>
                  <Plus className="size-3.5" strokeWidth={1.7} />
                  新建邮箱
                </Button>
              }
            />

            <div className="mt-3 flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => navigate('/accounts')}
              >
                <ArrowLeft className="size-3.5" strokeWidth={1.7} />
                返回主号列表
              </Button>
              <Button type="button" variant="outline" size="xs" asChild>
                <Link to={`/vault?account=${account.id}`}>
                  <Star className="size-3.5" strokeWidth={1.7} />
                  本主号自用{vaultCount > 0 ? ` (${vaultCount})` : ''}
                </Link>
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={handleSync}
                disabled={syncing}
              >
                <RefreshCw
                  className={`size-3.5 ${syncing ? 'animate-spin' : ''}`}
                  strokeWidth={1.7}
                />
                立即同步
              </Button>
              <SyncStatusBadge
                enabled={account.enabled}
                status={account.last_sync_status}
                error={account.last_sync_error}
              />
            </div>

            {account.last_sync_error ? (
              <p
                className="mt-3 rounded-[var(--ds-radius-control)] border px-3 py-2 text-xs leading-normal"
                style={{
                  backgroundColor: 'var(--ds-status-danger-soft)',
                  borderColor: 'var(--ds-status-danger-border)',
                  color: 'var(--ds-status-danger-text)',
                }}
              >
                {account.last_sync_error}
              </p>
            ) : null}
          </div>

          {!custom ? (
            <div
              className="mt-4 space-y-2.5 border-t pt-3.5"
              style={{ borderColor: 'var(--ds-border-default)' }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <StatusPill tone={appleAuthenticated ? 'success' : 'neutral'} bordered>
                    {appleAuthenticated
                      ? `Apple 已登录 (${appleRegionLabel})`
                      : 'Apple 未登录'}
                  </StatusPill>
                  {appleAuthenticated && appleSession?.apple_id ? (
                    <span
                      className="truncate text-xs"
                      style={{
                        color: 'var(--ds-text-muted)',
                        fontFamily: 'var(--ds-font-prose)',
                      }}
                    >
                      {appleSession.apple_id}
                    </span>
                  ) : null}
                </div>
                {appleAuthenticated && appleSession?.expires_at ? (
                  <span
                    className="shrink-0 text-xs tabular-nums"
                    style={{ color: 'var(--ds-text-muted)' }}
                  >
                    到期 {formatShortTime(appleSession.expires_at)}
                  </span>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={handleSyncAppleAliases}
                  disabled={syncingApple}
                >
                  <RefreshCw
                    className={`size-3.5 ${syncingApple ? 'animate-spin' : ''}`}
                    strokeWidth={1.7}
                  />
                  同步隐私邮箱
                </Button>
                <Button type="button" variant="outline" size="xs" onClick={openAppleDialog}>
                  <KeyRound className="size-3.5" strokeWidth={1.7} />
                  Apple 登录 / 2FA
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => setMaddyOpen(true)}
                >
                  <Server className="size-3.5" strokeWidth={1.7} />
                  {maddyConnected ? '切换 Maddy 转发' : '接入本机 Maddy'}
                </Button>
                {appleAuthenticated ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => setAppleLogoutOpen(true)}
                  >
                    <LogOut className="size-3.5" strokeWidth={1.7} />
                    退出 Apple 登录
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}
        </Card>

        {custom ? (
          <Card className="flex flex-col justify-between p-4 sm:p-5 xl:col-span-5">
            <SectionCardHeading
              className="ds-heading-safe"
              title="自动生成随机邮箱"
              subtitle={`按 8–12 位随机英文数字 + @${suffix} 生成，不调用 iCloud 规则，单次最多 1000 个。`}
              badge="自定义规则"
            />
            <div className="mt-4 flex flex-wrap items-end gap-2">
              <div className="w-32 space-y-1.5">
                <label
                  htmlFor="random-alias-count"
                  className="text-xs font-medium"
                  style={{ color: 'var(--ds-text-subtle)' }}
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
                  className="tabular-nums"
                />
              </div>
              <Button
                type="button"
                size="sm"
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
            </div>
          </Card>
        ) : null}

        {showAutoCard && autoCreation && autoBadge ? (
          <Card className="flex flex-col justify-between p-4 sm:p-5 xl:col-span-7">
            <div>
              <SectionCardHeading
                className="ds-heading-safe"
                title="自动创建隐私邮箱"
                subtitle={autoLastSummary}
                rightSlot={
                  <StatusPill tone={autoBadge.tone} bordered>
                    {autoBadge.label}
                  </StatusPill>
                }
              />

              {autoActive ? (
                <>
                  <div className="mt-3.5 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                    <div
                      className="rounded-[var(--ds-radius-control)] px-3 py-2"
                      style={{ backgroundColor: 'var(--ds-surface-soft)' }}
                    >
                      <div className="text-[11px]" style={{ color: 'var(--ds-text-muted)' }}>
                        已完成 / 目标
                      </div>
                      <div
                        className="mt-0.5 text-sm font-semibold tabular-nums"
                        style={{ color: 'var(--ds-text-primary)' }}
                      >
                        {autoCompleted} / {autoTarget}
                      </div>
                    </div>
                    <div
                      className="rounded-[var(--ds-radius-control)] px-3 py-2"
                      style={{ backgroundColor: 'var(--ds-surface-soft)' }}
                    >
                      <div className="text-[11px]" style={{ color: 'var(--ds-text-muted)' }}>
                        下次执行
                      </div>
                      <div
                        className="mt-0.5 text-sm font-semibold tabular-nums"
                        style={{ color: 'var(--ds-text-primary)' }}
                      >
                        {formatShortTime(autoCreation.next_run_at || autoCreation.planned_at)}
                      </div>
                    </div>
                    <div
                      className="rounded-[var(--ds-radius-control)] px-3 py-2"
                      style={{ backgroundColor: 'var(--ds-surface-soft)' }}
                    >
                      <div className="text-[11px]" style={{ color: 'var(--ds-text-muted)' }}>
                        最近尝试
                      </div>
                      <div
                        className="mt-0.5 text-sm font-semibold tabular-nums"
                        style={{ color: 'var(--ds-text-primary)' }}
                      >
                        {formatShortTime(autoCreation.last_attempted_at)}
                      </div>
                    </div>
                    <div
                      className="rounded-[var(--ds-radius-control)] px-3 py-2"
                      style={{ backgroundColor: 'var(--ds-surface-soft)' }}
                    >
                      <div className="text-[11px]" style={{ color: 'var(--ds-text-muted)' }}>
                        最近创建
                      </div>
                      <div
                        className="mt-0.5 text-sm font-semibold tabular-nums"
                        style={{ color: 'var(--ds-text-primary)' }}
                      >
                        {formatShortTime(autoCreation.last_created_at)}
                      </div>
                    </div>
                  </div>

                  {autoTarget > 0 ? (
                    <div className="mt-3.5 space-y-1.5">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span
                          className="truncate tabular-nums"
                          style={{ color: 'var(--ds-text-muted)' }}
                        >
                          {autoCreation.planned_times?.length
                            ? `计划时间：${autoCreation.planned_times.map((t) => formatShortTime(t)).join('、')}`
                            : '任务进度'}
                        </span>
                        <span
                          className="shrink-0 font-semibold tabular-nums"
                          style={{ color: 'var(--ds-text-primary)' }}
                        >
                          {autoPct}%
                        </span>
                      </div>
                      <Progress
                        className="h-[5px]"
                        value={autoPct}
                        aria-label="自动创建隐私邮箱进度"
                      />
                    </div>
                  ) : autoCreation.planned_times?.length ? (
                    <p
                      className="mt-2.5 text-xs tabular-nums"
                      style={{ color: 'var(--ds-text-muted)' }}
                    >
                      计划时间：{autoCreation.planned_times.map((t) => formatShortTime(t)).join('、')}
                    </p>
                  ) : null}

                  {autoCreation.last_error ? (
                    <p
                      className="mt-2.5 rounded-[var(--ds-radius-control)] border px-3 py-1.5 text-xs leading-normal"
                      style={{
                        backgroundColor: 'var(--ds-status-danger-soft)',
                        borderColor: 'var(--ds-status-danger-border)',
                        color: 'var(--ds-status-danger-text)',
                      }}
                    >
                      最近错误：{autoCreation.last_error}
                    </p>
                  ) : null}
                </>
              ) : (
                <p
                  className="mt-3.5 rounded-[var(--ds-radius-control)] px-3 py-2.5 text-xs leading-relaxed"
                  style={{
                    backgroundColor: 'var(--ds-surface-soft)',
                    color: 'var(--ds-text-muted)',
                  }}
                >
                  当前没有运行中的自动创建任务。填写目标数量提交新任务，或直接点击「立即创建 1 个」。
                </p>
              )}
            </div>

            <div
              className="mt-4 flex flex-wrap items-end gap-2 border-t pt-3.5"
              style={{ borderColor: 'var(--ds-border-default)' }}
            >
              <div className="w-36 space-y-1">
                <label
                  htmlFor="auto-target-count"
                  className="whitespace-nowrap text-[11px] font-medium"
                  style={{ color: 'var(--ds-text-muted)' }}
                >
                  目标数量（1–1000）
                </label>
                <Input
                  id="auto-target-count"
                  type="number"
                  min={1}
                  max={1000}
                  value={autoTargetCount}
                  onChange={(e) => setAutoTargetCount(e.target.value)}
                  className="h-8 tabular-nums"
                />
              </div>
              <Button
                type="button"
                size="sm"
                onClick={() => handleAutoCreation(true)}
                disabled={autoBusy || !account.enabled}
              >
                {autoBusy ? (
                  <RefreshCw className="size-3.5 animate-spin" strokeWidth={1.7} />
                ) : (
                  <Plus className="size-3.5" strokeWidth={1.7} />
                )}
                提交生成任务
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="tabular-nums"
                onClick={handleCreateAliasNow}
                disabled={
                  !account.enabled ||
                  !appleAuthenticated ||
                  createNowBusy ||
                  createNowCooldown > 0
                }
              >
                {createNowBusy ? (
                  <RefreshCw className="size-3.5 animate-spin" strokeWidth={1.7} />
                ) : (
                  <Zap className="size-3.5" strokeWidth={1.7} />
                )}
                {createNowCooldown > 0 ? `${createNowCooldown}s` : '立即创建 1 个'}
              </Button>
              {autoActive ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => handleAutoCreation(false)}
                  disabled={autoBusy}
                >
                  停止任务
                </Button>
              ) : null}
            </div>
          </Card>
        ) : null}
      </div>

      <Card className="p-3.5 sm:p-4">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex min-w-[220px] flex-1 items-center">
            <Search
              className="pointer-events-none absolute left-3 size-4"
              strokeWidth={1.7}
              style={{ color: 'var(--ds-icon-muted)' }}
            />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="筛选当前主号下的隐私邮箱…"
              aria-label="筛选当前主号下的隐私邮箱"
              className="pl-9 pr-9"
            />
            {query ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="absolute right-1.5"
                onClick={() => setQuery('')}
                aria-label="清空搜索"
              >
                <X className="size-3.5" strokeWidth={1.7} />
              </Button>
            ) : null}
          </div>
          {hasQuery ? (
            <span
              className="shrink-0 text-xs tabular-nums"
              style={{ color: 'var(--ds-text-muted)' }}
            >
              找到 {filtered.length} 个
            </span>
          ) : null}
          {groups.length > 1 ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="shrink-0"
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

        {filtered.length > 0 ? (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs">
              <Checkbox
                checked={allFilteredSelected ? true : someFilteredSelected ? 'indeterminate' : false}
                onCheckedChange={(v) =>
                  setSelectedIds(v === true ? new Set(filtered.map((x) => x.id)) : new Set())
                }
                aria-label={hasQuery ? '全选搜索结果' : '全选可操作邮箱'}
              />
              <span style={{ color: 'var(--ds-text-subtle)' }}>
                {hasQuery ? '全选搜索结果' : '全选可操作邮箱'}
              </span>
              <span className="tabular-nums" style={{ color: 'var(--ds-text-muted)' }}>
                已选择 {selectedIds.size} 个
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {selectedIds.size > 0 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => setSelectedIds(new Set())}
                  disabled={batchBusy}
                >
                  取消选择
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="tabular-nums"
                onClick={() => handleBatchCopy('otp')}
                disabled={batchBusy || selectedIds.size === 0}
              >
                <Copy className="size-3.5" strokeWidth={1.7} />
                复制选中取码 ({selectedIds.size})
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="tabular-nums"
                onClick={() => handleBatchCopy('otp', true)}
                disabled={batchBusy || selectedIds.size === 0}
              >
                导出 TXT
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="tabular-nums"
                onClick={() => handleBatchCopy('view')}
                disabled={batchBusy || selectedIds.size === 0}
              >
                <Link2 className="size-3.5" strokeWidth={1.7} />
                复制选中 view ({selectedIds.size})
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="tabular-nums"
                onClick={handleBatchCopyImap}
                disabled={batchBusy || imapEligible.length === 0}
              >
                <KeyRound className="size-3.5" strokeWidth={1.7} />
                复制选中 IMAP ({imapEligible.length})
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="xs"
                className="tabular-nums"
                onClick={() => setBatchDeleteOpen(true)}
                disabled={batchBusy || selectedIds.size === 0}
              >
                <Trash2 className="size-3.5" strokeWidth={1.7} />
                删除选中 ({selectedIds.size})
              </Button>
            </div>
          </div>
        ) : null}

        {batchProgress ? (
          <div className="mt-3 space-y-1.5">
            <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
              <span style={{ color: 'var(--ds-text-subtle)' }}>
                {batchProgress.label} {batchProgress.completed} / {batchProgress.total}
              </span>
              <span className="font-semibold" style={{ color: 'var(--ds-text-primary)' }}>
                {batchPct}%
              </span>
            </div>
            <Progress className="h-[5px]" value={batchPct} aria-label={batchProgress.label} />
          </div>
        ) : null}
      </Card>

      <div id="alias-date-directories" className="space-y-3">
        {filtered.length === 0 ? (
          <Card className="py-14 text-center text-sm" style={{ color: 'var(--ds-text-muted)' }}>
            {hasQuery ? '没有匹配的隐私邮箱' : '当前主号暂无外部隐私邮箱'}
          </Card>
        ) : (
          groups.map((group) => {
            const open = openGroupKeys.has(group.key);
            const groupChecked = groupSelectionState(group.items);
            return (
              <Card key={group.key} className="overflow-hidden py-0">
                <div className="flex flex-col gap-2 px-4 py-2.5 transition-colors hover:bg-[var(--ds-surface-row-hover)] sm:flex-row sm:items-center sm:justify-between">
                  <Button
                    type="button"
                    variant="ghost"
                    aria-expanded={open}
                    aria-controls={`alias-date-group-${group.key}`}
                    onClick={() => toggleGroup(group.key)}
                    className="h-auto min-w-0 flex-1 justify-start gap-2.5 px-1 py-0.5 text-left hover:bg-transparent"
                  >
                    {open ? (
                      <ChevronDown
                        className="size-4 shrink-0"
                        strokeWidth={1.7}
                        style={{ color: 'var(--ds-text-muted)' }}
                      />
                    ) : (
                      <ChevronRight
                        className="size-4 shrink-0"
                        strokeWidth={1.7}
                        style={{ color: 'var(--ds-text-muted)' }}
                      />
                    )}
                    <Calendar
                      className="size-4 shrink-0"
                      strokeWidth={1.7}
                      style={{ color: 'var(--ds-text-subtle)' }}
                    />
                    <span
                      className="truncate text-sm font-semibold"
                      style={{ color: 'var(--ds-text-primary)' }}
                    >
                      {group.label}
                    </span>
                    <span
                      className="inline-flex shrink-0 items-center rounded-[var(--ds-radius-pill)] px-2 py-0.5 text-[length:var(--ds-font-xs)] tabular-nums"
                      style={{
                        backgroundColor: 'var(--ds-surface-pill)',
                        color: 'var(--ds-text-subtle)',
                      }}
                    >
                      {group.items.length} 个
                    </span>
                  </Button>
                  <label className="flex shrink-0 cursor-pointer items-center gap-2 select-none">
                    <Checkbox
                      checked={groupChecked}
                      onCheckedChange={(v) => toggleGroupSelection(group.items, v === true)}
                      aria-label={`全选 ${group.label}`}
                    />
                    <span className="text-xs" style={{ color: 'var(--ds-text-muted)' }}>
                      全选此日期目录
                    </span>
                  </label>
                </div>
                <div
                  id={`alias-date-group-${group.key}`}
                  hidden={!open}
                  className="border-t"
                  style={{ borderColor: 'var(--ds-border-default)' }}
                >
                  {open ? (
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="w-10 py-2.5 pl-4">
                            <span className="sr-only">选择</span>
                          </TableHead>
                          <TableHead className="py-2.5">隐私邮箱</TableHead>
                          <TableHead className="hidden py-2.5 whitespace-nowrap sm:table-cell">
                            最新邮件
                          </TableHead>
                          <TableHead className="hidden py-2.5 whitespace-nowrap lg:table-cell">
                            同步状态
                          </TableHead>
                          <TableHead className="hidden py-2.5 whitespace-nowrap md:table-cell">
                            启用
                          </TableHead>
                          <TableHead className="py-2.5 pr-4 text-right">复制 / 操作</TableHead>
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
                              data-state={checked ? 'selected' : undefined}
                            >
                              <TableCell className="py-2.5 pl-4">
                                <Checkbox
                                  checked={checked}
                                  onCheckedChange={(v) => toggleOne(item.id, v === true)}
                                  aria-label={`选择 ${item.address}`}
                                />
                              </TableCell>
                              <TableCell className="py-2.5">
                                <EmailAddressCell
                                  address={item.address}
                                  label={item.label}
                                  onCopy={(address) =>
                                    copyWithFeedback(address, '邮箱地址已复制')
                                  }
                                />
                              </TableCell>
                              <TableCell
                                className="hidden py-2.5 text-xs tabular-nums whitespace-nowrap sm:table-cell"
                                style={{ color: 'var(--ds-text-muted)' }}
                              >
                                {formatShortTime(item.latest_received_at)}
                              </TableCell>
                              <TableCell className="hidden py-2.5 whitespace-nowrap lg:table-cell">
                                <SyncStatusBadge
                                  enabled={item.enabled}
                                  status={item.last_sync_status}
                                  error={item.last_sync_error}
                                />
                              </TableCell>
                              <TableCell className="hidden py-2.5 md:table-cell">
                                <Switch
                                  checked={item.enabled}
                                  onCheckedChange={() => handleToggleEnabled(item)}
                                  aria-label={`${item.enabled ? '停用' : '启用'} ${item.address}`}
                                />
                              </TableCell>
                              <TableCell className="py-2.5 pr-4 whitespace-nowrap">
                                <div className="flex items-center justify-end gap-1">
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      <Button
                                        type="button"
                                        variant="outline"
                                        size={unread > 0 ? 'xs' : 'icon-xs'}
                                        className={unread > 0 ? 'px-1.5' : undefined}
                                        onClick={() => openInbox(item.address, false)}
                                        aria-label={
                                          unread > 0 ? `查看邮件（${unread} 封未读）` : '查看邮件'
                                        }
                                      >
                                        <MailOpen className="size-3.5" strokeWidth={1.7} />
                                        <UnreadBadge count={unread} />
                                      </Button>
                                    </TooltipTrigger>
                                    <TooltipContent>
                                      {unread > 0 ? `查看邮件（${unread} 封未读）` : '查看邮件'}
                                    </TooltipContent>
                                  </Tooltip>
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="xs"
                                    className="hidden sm:inline-flex"
                                    onClick={() => handleCopyOtp(item)}
                                  >
                                    取码
                                  </Button>
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="xs"
                                    className="hidden sm:inline-flex"
                                    onClick={() => handleCopyView(item)}
                                  >
                                    view
                                  </Button>
                                  {imapReady ? (
                                    <Button
                                      type="button"
                                      variant="outline"
                                      size="xs"
                                      className="hidden xl:inline-flex"
                                      onClick={() =>
                                        copyWithFeedback(
                                          formatImapExportLine(item),
                                          '已复制 IMAP 格式'
                                        )
                                      }
                                    >
                                      IMAP
                                    </Button>
                                  ) : null}
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      <Button
                                        type="button"
                                        variant="outline"
                                        size="icon-xs"
                                        className="hidden sm:inline-flex"
                                        onClick={() => setVaultTarget(item)}
                                        aria-label="移入自用"
                                        style={{
                                          backgroundColor: 'var(--ds-accent-gold-soft)',
                                          borderColor: 'var(--ds-status-warning-border)',
                                          color: 'var(--ds-accent-gold)',
                                        }}
                                      >
                                        <Star className="size-3.5" strokeWidth={1.7} />
                                      </Button>
                                    </TooltipTrigger>
                                    <TooltipContent>移入自用收藏</TooltipContent>
                                  </Tooltip>
                                  <DropdownMenu>
                                    <DropdownMenuTrigger asChild>
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="icon-xs"
                                        aria-label="更多"
                                      >
                                        <MoreHorizontal
                                          className="size-3.5"
                                          strokeWidth={1.7}
                                        />
                                      </Button>
                                    </DropdownMenuTrigger>
                                    <DropdownMenuContent align="end" className="w-48">
                                      <DropdownMenuItem
                                        className="sm:hidden"
                                        onClick={() => handleCopyOtp(item)}
                                      >
                                        <Copy className="size-3.5" strokeWidth={1.7} />
                                        复制取码
                                      </DropdownMenuItem>
                                      <DropdownMenuItem
                                        className="sm:hidden"
                                        onClick={() => handleCopyView(item)}
                                      >
                                        <Link2 className="size-3.5" strokeWidth={1.7} />
                                        复制 view
                                      </DropdownMenuItem>
                                      <DropdownMenuItem
                                        className="sm:hidden"
                                        onClick={() => setVaultTarget(item)}
                                      >
                                        <Star className="size-3.5" strokeWidth={1.7} />
                                        移入自用收藏
                                      </DropdownMenuItem>
                                      <DropdownMenuSeparator className="sm:hidden" />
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
                                          <Link2
                                            className="size-3.5"
                                            strokeWidth={1.7}
                                          />
                                          复制旧直达链接
                                        </DropdownMenuItem>
                                      ) : null}
                                      <DropdownMenuItem onClick={() => setLabelTarget(item)}>
                                        <Pencil className="size-3.5" strokeWidth={1.7} />
                                        编辑备注
                                      </DropdownMenuItem>
                                      <DropdownMenuCheckboxItem
                                        checked={item.enabled}
                                        onCheckedChange={() => handleToggleEnabled(item)}
                                      >
                                        启用邮箱
                                      </DropdownMenuCheckboxItem>
                                      <DropdownMenuSeparator />
                                      <DropdownMenuItem
                                        onClick={() => handleRotate(item, 'key')}
                                      >
                                        <KeyRound className="size-3.5" strokeWidth={1.7} />
                                        轮换 API Key
                                      </DropdownMenuItem>
                                      <DropdownMenuItem
                                        onClick={() => handleRotate(item, 'credentials')}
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
              </Card>
            );
          })
        )}
      </div>

      <AccountModal
        open={editOpen}
        editing={account}
        onOpenChange={setEditOpen}
        onSuccess={() => loadDetail(true)}
      />

      <AliasCreateModal
        open={createOpen}
        accounts={singleAccountList}
        defaultAccountId={account.id}
        onOpenChange={setCreateOpen}
        onSuccess={() => loadDetail(true)}
      />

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
        title="编辑备注"
        address={labelTarget?.address || ''}
        initialNote={labelTarget?.label || ''}
        description="修改当前隐私邮箱的备注标签。"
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
        open={batchDeleteOpen}
        onOpenChange={setBatchDeleteOpen}
        title={`批量删除 ${selectedIds.size} 个邮箱`}
        description="此操作将永久删除所选的隐私邮箱及其邮件记录，不可恢复。"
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
        onBound={() => loadDetail(true)}
      />

      <Dialog
        open={appleOpen}
        onOpenChange={(open) => {
          setAppleOpen(open);
          if (!open) {
            setApplePassword('');
            setAppleCode('');
          }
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
                    className="text-xs font-medium"
                    style={{ color: 'var(--ds-text-subtle)' }}
                  >
                    Apple ID
                  </label>
                  <Input
                    id="apple-id"
                    value={appleId}
                    onChange={(e) => setAppleId(e.target.value)}
                    placeholder="name@example.com"
                    autoComplete="username"
                    style={{ fontFamily: 'var(--ds-font-prose)' }}
                  />
                </div>
                <div className="space-y-1.5">
                  <span
                    className="text-xs font-medium"
                    style={{ color: 'var(--ds-text-subtle)' }}
                  >
                    Apple 服务区域
                  </span>
                  <div>
                    <JellyRadio
                      compact
                      ariaLabel="Apple 服务区域"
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
                    className="text-xs font-medium"
                    style={{ color: 'var(--ds-text-subtle)' }}
                  >
                    Apple 账户密码
                  </label>
                  <Input
                    id="apple-id-password"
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
                  className="text-xs font-medium"
                  style={{ color: 'var(--ds-text-subtle)' }}
                >
                  6 位双重认证验证码
                </label>
                <Input
                  id="apple-2fa-code"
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
    </BlurFade>
  );
}
