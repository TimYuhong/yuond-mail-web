// Run via the esbuild command in docs/console-v4.md. All requests stay in memory.
import assert from 'node:assert/strict';
import { createBaseChartOption } from '../src/design-system/tokens/chart.js';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { MailStatLink, MailArtwork } from '../src/components/MailArtwork';
import { SenderMark } from '../src/components/SenderMark';
import { ConsoleStats } from '../src/components/ConsoleStats';
import { ConsoleRefresh, ConsoleReset } from '../src/components/ConsoleRefresh';
import { ConsoleFilter } from '../src/components/ConsoleFilter';
import { MailboxListToolbar } from '../src/components/MailboxListToolbar';
import { ConsoleSearch } from '../src/components/ConsoleSearch';
import { ImapCopyButton } from '../src/components/ImapCopyButton';
import { AccountList } from '../src/components/AccountList';
import { buildAccountRows } from '../src/lib/accountHealth';
import { AccountToolbar } from '../src/components/AccountToolbar';
import { EmailAddressCell, MailboxPreviewButton, MailboxReadButton } from '../src/components/MailboxActions';
import { StatusPill } from '../src/components/MailBadges';
import { api } from '../src/lib/api';
import { allMail } from '../src/lib/inboxHistory';
import { InboxPage } from '../src/pages/InboxPage';
import { MailNotificationPopover, MailRowContent, NoticeHistoryProvider } from '../src/components/MailNotificationPopover';
import { mailCache } from '../src/lib/mailCache';
import { fetchPreviewContent, checkDetailTarget } from '../src/lib/mailPreview';
import { TooltipProvider } from '../src/components/ui/tooltip';
import { BatchQuantity } from '../src/components/BatchGeneration';
import { OverviewDistribution } from '../src/components/OverviewDistribution';
import { accountSuffix, formatUnreadCount, maskedRelayTarget, usesLocalRelay } from '../src/lib/format';
import type { Account, AliasItem } from '../src/lib/types';
import { getTasks, startTask } from '../src/lib/tasks';
import { useAccountCards } from '../src/components/AccountCard';
import { AuthProvider } from '../src/context/AuthContext';
import { ForwardingPage, ForwardingCard } from '../src/pages/ForwardingPage';
import { TasksPage } from '../src/pages/TasksPage';
import { OverviewTrend } from '../src/components/OverviewTrend';
import { LogsPage } from '../src/pages/LogsPage';
import { AuditPage } from '../src/pages/AuditPage';
import { DesignPreferences } from '../src/components/DesignPreferences';

const render = (element: ReactElement) => renderToStaticMarkup(<MemoryRouter><TooltipProvider>{element}</TooltipProvider></MemoryRouter>);
for (const kind of ['tray', 'stack', 'unread', 'star'] as const) {
  const icon = render(<MailArtwork kind={kind} />);
  assert.match(icon, /src="data:image\/svg/);
  assert.match(icon, /alt=""/);
}
const unreadLink = render(<MailStatLink label="自用未读" value={3} to="/vault?account=1&unread=1" art="star" />);
assert.match(unreadLink, /href="\/vault\?account=1&amp;unread=1"/);
assert.match(render(<SenderMark sender=" Figma " />), /#a259ff/);
const unknownSender = render(<SenderMark sender="Figma Support &lt;user@example.org&gt;" />);
assert.match(unknownSender, /class="account-mark"/);
assert.doesNotMatch(unknownSender, /#a259ff|example.org|<img/);
assert.doesNotMatch(render(<SenderMark />), /account-mark|#a259ff/);
assert.match(render(<StatusPill tone="info">信息</StatusPill>), /var\(--mail-info\)/);
const quietChart = createBaseChartOption({ tooltip: { trigger: 'item' } }, { reducedMotion: true });
assert.equal(quietChart.animation, false);
assert.equal(quietChart.stateAnimation.duration, 0);
assert.equal(quietChart.tooltip.confine, true);
assert.equal(quietChart.tooltip.transitionDuration, 0);
assert.equal(quietChart.tooltip.trigger, 'item');
// Exercise the display boundary independently of the live notification retention limit.
assert.equal(formatUnreadCount(3, '+'), '+3');
assert.equal(formatUnreadCount(100, '+'), '99+');
for (const [count, expected] of [[0, '0'], [1, '1'], [99, '99'], [100, '99+'], [999, '99+']] as const) {
  assert.equal(formatUnreadCount(count), expected);
  const notices = Array.from({ length: count }, (_, i) => ({ id: String(i), title: '模拟消息', description: '', time: '' }));
  const bell = render(<AuthProvider><NoticeHistoryProvider items={notices}>
    <MailNotificationPopover reducedMotion />
  </NoticeHistoryProvider></AuthProvider>);
  assert.ok(bell.includes(`查看实时新信通知，${count} 条未看通知`));
  assert.equal(bell.includes(`<span aria-hidden="true" title="${count} 条未看通知">${expected}</span>`), count > 0);
  const tile = render(<MailStatLink label="外部未读" value={count} to="/aliases" art="unread" />);
  assert.ok(tile.includes(`<strong>${expected} <small>封</small>`));
}
const mailAddress = 'long-mailbox-local-name@studio.example';
const addressRow = render(<EmailAddressCell address={mailAddress} unread={104} onCopy={() => {}} />);
assert.ok(addressRow.includes(`aria-label="${mailAddress}"`));
assert.match(addressRow, /title="104 封未读">99\+ 封未读/);
assert.match(render(<MailboxReadButton layout="alias" unread={100} onClick={() => {}} />), /查看邮件（100 封未读）/);
for (const layout of ['alias', 'account', 'vault'] as const) {
  assert.match(render(<MailboxReadButton layout={layout} unread={2} onClick={() => {}} />), /aria-label="查看邮件（2 封未读）"/);
}
const vaultPreview = render(<MailboxPreviewButton layout="vault" rowId={7} aliasId={23} expanded onToggle={() => {}} />);
assert.match(vaultPreview, /id="alias-preview-trigger-7"/);
assert.match(vaultPreview, /aria-controls="latest-preview-23"/);
const mailboxFilters = render(<ConsoleStats label="筛选外部邮箱" controls="aliases-table-panel"
  value="all" onChange={() => {}} unit="" options={[
    { value: 'all', label: '全部', count: 0, art: <MailArtwork kind="stack" /> },
    { value: 'icloud', label: 'iCloud', count: '—' },
    { value: 'custom', label: '自建域名', count: 109 },
    { value: 'unread', label: '有未读', count: 105 },
  ]} />);
assert.match(mailboxFilters, /aria-label="全部 0"/);
assert.match(mailboxFilters, /aria-label="iCloud"/);
assert.match(mailboxFilters, /aria-label="自建域名 109"/);
assert.match(mailboxFilters, /aria-label="有未读 105"/);
assert.match(mailboxFilters, />109<\/span>/);
assert.doesNotMatch(mailboxFilters, /99\+/);
assert.match(mailboxFilters, /data-sliding-segments/);
assert.match(mailboxFilters, /console-stat-tabs/);
const timeWindows = render(<ConsoleFilter<number> label="性能统计时间窗口" value={3600} onChange={() => {}}
  options={[{ value: 300, label: '5分钟' }, { value: 3600, label: '1小时' }]} />);
assert.match(timeWindows, /role="radiogroup"/);
assert.match(timeWindows, /role="radio"[^>]*aria-checked="true"[^>]*tabindex="0"[^>]*>1小时/i);
assert.match(timeWindows, /data-sliding-segments/);
const settingsTabs = render(<ConsoleFilter label="设置页签" value="status" onChange={() => {}}
  tabs={{ idPrefix: 'tab-', panelPrefix: 'panel-' }}
  options={[{ value: 'status', label: '系统状态' }, { value: 'perf', label: '性能监控' }]} />);
assert.match(settingsTabs, /role="tablist"/);
assert.match(settingsTabs, /id="tab-status" role="tab" aria-selected="true" aria-controls="panel-status"/);
assert.match(settingsTabs, /aria-selected="false" aria-controls="panel-perf" tabindex="-1"/i);
assert.doesNotMatch(settingsTabs, /aria-checked/);
const search = (value: string) => render(<ConsoleSearch label="搜索日志" placeholder="搜索…" value={value}
  onChange={() => {}} onClear={() => {}} onSubmit={() => {}} />);
assert.match(search('imap'), /role="search" aria-label="搜索日志"/);
assert.match(search('imap'), /aria-label="清空搜索"/);
assert.doesNotMatch(search(''), /aria-label="清空搜索"/);
const toolbar = render(<AccountToolbar rows={[]} filter="all" query="" onFilterChange={() => {}} onQueryChange={() => {}} />);
assert.match(toolbar, /aria-label="需关注 0 个"/);
assert.match(toolbar, /type="search"/);
assert.match(toolbar, /data-sliding-segments/);
assert.match(render(<ConsoleReset label="重置筛选" onClick={() => {}} />), /aria-label="重置筛选"/);
const busyRefresh = render(<ConsoleRefresh label="刷新收件箱" busy onClick={() => {}} />);
assert.match(busyRefresh, /aria-label="刷新收件箱"/);
assert.match(busyRefresh, /aria-busy="true"/);
assert.match(busyRefresh, /disabled=""/);
assert.match(busyRefresh, /motion-safe:animate-spin/);
const manualRefresh = render(<ConsoleRefresh label="刷新日志" busy disabled={false} onClick={() => {}} />);
assert.doesNotMatch(manualRefresh, /disabled=""/);
const emptyTasks = render(<TasksPage />);
assert.match(emptyTasks, /暂无任务/);
assert.match(emptyTasks, /aria-label="搜索任务"/);
assert.match(emptyTasks, /aria-label="全部 0 项"/);
const quantity = render(<BatchQuantity id="test-count" value="10" onChange={() => {}} />);
for (const count of [5, 10, 50]) assert.ok(quantity.includes(`aria-label="填入 ${count} 个"`));
assert.match(quantity, /max="1000"/);
const account = { email: 'custom@example.com', imap_host: ' MX.Example.com ' } as Account;
assert.equal(usesLocalRelay(account, 'mx.example.com'), true);
assert.equal(usesLocalRelay(account, ''), false);
assert.equal(usesLocalRelay(null, 'mx.example.com'), false);
assert.equal(maskedRelayTarget(' relay-user@mx.example.com '), 'r•••@mx.example.com');
assert.equal(maskedRelayTarget('internal_username'), '已配置收件账号');
assert.equal(maskedRelayTarget(null), '已配置收件账号');
assert.match(emptyTasks, /进行中 0 项.*需处理 0 项.*已完成 0 项/);
const forwarding = render(<AuthProvider><ForwardingPage /></AuthProvider>);
assert.match(forwarding, /搜索转发主号/);
assert.match(forwarding, /Maddy 转发/);
function ForwardingSample({ sample }: { sample: Account }) {
  const cards = useAccountCards();
  return <ForwardingCard account={sample} cards={cards} mailHost="mx.example.com" onConfigure={() => {}} />;
}
const relayAccount = { ...account, id: 24, enabled: true, name: '示例主号', email: 'tim@icloud.example', imap_username: 'relay-private@domain.example' };
const relayCard = render(<ForwardingSample sample={relayAccount} />);
assert.match(relayCard, /account-list-card/);
for (const card of [relayCard, unreadLink]) {
  assert.match(card, /console-lift/);
  assert.match(card, /lucide-arrow-up-right/);
}
assert.match(relayCard, /account-list-status/);
assert.match(relayCard, /account-list-metrics account-forward-target/);
assert.doesNotMatch(relayCard, /op-card-recessed/);
assert.match(relayCard, /account-list-relay-btn/);
assert.match(toolbar, /console-stat-tabs/);
assert.match(toolbar, /aria-label="全部 0 个"/);
assert.doesNotMatch(toolbar, /待确认/);
const longAddress = 'notification.office-12345678901234567890@department.example';
const healthRows = buildAccountRows([
  { ...relayAccount, last_sync_status: 'ok', alias_count: 12345 },
  { ...relayAccount, id: 25, last_sync_status: 'error', email: longAddress, alias_count: 3 },
  { ...relayAccount, id: 26, enabled: false, alias_count: 0 },
  { ...relayAccount, id: 27, last_sync_status: '', alias_count: 1 },
], [], 'mx.example.com', 'ready');
const statusBar = render(<AccountToolbar rows={healthRows} filter="attention" query=""
  onFilterChange={() => {}} onQueryChange={() => {}} />);
assert.match(statusBar, /aria-label="全部 4 个"/);
assert.match(statusBar, /aria-label="自建域名 0 个"/);
assert.match(statusBar, /aria-label="iCloud 4 个"/);
assert.match(statusBar, /data-attention="err"/);
assert.match(statusBar, />12349</);
assert.match(statusBar, /待确认/);
assert.match(statusBar, /role="radio" aria-checked="true" aria-controls="account-results" tabindex="0"[^>]*aria-label="需关注 1 个"/i);
const mixed = render(<AccountToolbar rows={[{ ...healthRows[0], custom: true }, healthRows[1]]} filter="custom"
  query="unmatched" onFilterChange={() => {}} onQueryChange={() => {}} />);
assert.match(mixed, /aria-label="全部 2 个"/);
assert.match(mixed, /aria-checked="true"[^>]*aria-label="自建域名 1 个"/);
assert.match(mixed, /aria-label="iCloud 1 个"/);
assert.match(mixed, /aria-label="需关注 1 个"/);
assert.match(mixed, />12348</);
const checking = render(<AccountToolbar rows={[healthRows[3]]} filter="all" checking
  query="" onFilterChange={() => {}} onQueryChange={() => {}} />);
assert.match(checking, /aria-busy="true"/);
assert.match(checking, /需关注，正在检查/);
assert.doesNotMatch(checking, /需关注 0 个|待确认/);
const incomplete = render(<AccountToolbar rows={[{ ...healthRows[0], count: null }]} filter="all"
  query="" onFilterChange={() => {}} onQueryChange={() => {}} />);
assert.match(incomplete, /部分主号邮箱数暂不可用/);
assert.match(incomplete, />—</);
const accountGrid = render(<AccountList rows={healthRows} syncingIds={new Set([25])}
  onSync={async () => true} onRelay={() => {}} onEdit={() => {}} onDelete={() => {}} />);
assert.match(accountGrid, /id="account-results"/);
assert.match(accountGrid, /section=mailboxes/);
assert.match(accountGrid, /aria-label="复制主号邮箱/);
assert.ok(accountGrid.includes(`<bdi>${longAddress}</bdi>`));
assert.match(accountGrid, /最近同步失败/);
assert.match(accountGrid, />12345<\/strong> 个邮箱/);
assert.match(accountGrid, /aria-label="正在同步 示例主号"/);
assert.match(accountGrid, /aria-label="更多操作 示例主号"/);
assert.match(accountGrid, /account-list-relay-btn/);
assert.doesNotMatch(accountGrid, /MX.Example.com|主号 #24/);
const alias = { address: 'test@example.com', imap_password: 'example-password',
  client_id: 'example-client', refresh_token: 'example-refresh' } as AliasItem;
const imapButton = render(<ImapCopyButton item={alias} />);
assert.match(imapButton, /复制 IMAP 凭证/);
assert.doesNotMatch(imapButton, /example-password|example-client|example-refresh/);
for (const key of ['address', 'imap_password', 'client_id', 'refresh_token']) {
  assert.equal(render(<ImapCopyButton item={{ ...alias, [key]: '' }} />), '');
}
assert.ok(relayCard.includes('href="/accounts/24"'));
assert.match(relayCard, /查看配置 · 示例主号/);
assert.match(relayCard, /r•••@domain.example/);
assert.doesNotMatch(relayCard, /relay-private/);
const directCard = render(<ForwardingSample sample={{ ...relayAccount, imap_host: 'imap.icloud.example' }} />);
assert.match(directCard, /直接收取/);
assert.match(directCard, /imap.icloud.example/);
assert.match(directCard, /配置转发 · 示例主号/);
assert.doesNotMatch(directCard, /relay-private|domain.example/);
const unknownCard = render(<ForwardingSample sample={{ ...relayAccount, enabled: false, imap_host: ' ' }} />);
assert.match(unknownCard, /已停用 · 待确认/);
assert.doesNotMatch(unknownCard, /直接收取|relay-private/);
assert.equal(accountSuffix(account), 'example.com');
assert.equal(accountSuffix({ ...account, email_suffix: '@custom.example' }), 'custom.example');
const distribution = render(<OverviewDistribution external={2} vault={1} cloud={1} custom={2} loading={false} />);
assert.match(distribution, /aria-label="统计维度"/);
assert.match(distribution, /data-sliding-segments/);
assert.equal(distribution.match(/ov-dist-ring-arc/g)?.length, 2);
assert.equal(distribution.match(/aria-pressed="false"/g)?.length, 2);
assert.match(distribution, /66.7%/);
assert.match(distribution, /33.3%/);
const oneSegment = render(<OverviewDistribution external={0} vault={3} cloud={1} custom={2} loading={false} />);
assert.equal(oneSegment.match(/ov-dist-ring-arc/g)?.length, 1);
assert.equal(oneSegment.match(/aria-pressed="false"/g)?.length, 1);
for (const [external, vault, cloud, custom, expected] of [
  [null, null, null, null, '加载中'],
  [0, 0, 0, 0, '0.0%'],
  [1, 2, null, 1, '数据不完整'],
  [1, 2, 1, 1, '合计不一致'],
] as const) {
  const chart = render(<OverviewDistribution external={external} vault={vault}
    cloud={cloud} custom={custom} loading={external === null} />);
  assert.ok(chart.includes(expected));
  assert.doesNotMatch(chart, /ov-dist-ring-arc|aria-pressed|NaN|Infinity/);
}
assert.match(emptyTasks, /console-topbar-count|console-flush-page/);
for (const [html, count, panel] of [
  [emptyTasks, 4, 'tasks-table-panel'],
  [forwarding, 3, 'forwarding-list'],
  [render(<AuditPage />), 3, 'audit-table-panel'],
  [render(<LogsPage />), 5, 'logs-table-panel'],
] as const) {
  assert.match(html, /data-sliding-segments/);
  assert.match(html, /class="op-seg-plate"/);
  assert.equal(html.split(`aria-controls="${panel}"`).length - 1, count);
  assert.equal((html.match(/aria-checked="true"/g) ?? []).length, 1);
}
assert.match(render(<DesignPreferences />), /减少动效/);
assert.match(render(<AuditPage />), /筛选审计记录/);
for (const scale of [0, 1]) {
  const data = {
    as_of: 1730000000,
    daily: Array(7).fill(1),
    hourly: Array.from({ length: 24 }, (_, i) => i * scale),
  };
  const html = render(<OverviewTrend data={data} loading={false} error={null} onRetry={() => {}} />);
  assert.match(html, /aria-label="收件统计时段"/);
  assert.match(html, /polyline/);
  assert.doesNotMatch(html, /NaN|Infinity/);
  assert.equal(html.match(/class="ov-trend-bar"/g)?.length, 24);
}
const history = render(<AuthProvider><NoticeHistoryProvider items={[]}><InboxPage /></NoticeHistoryProvider></AuthProvider>);
assert.match(history, /阅读状态/);
assert.match(history, /按主号筛选邮件/);
assert.match(history, /下一页/);
const hidden = render(<MailRowContent mail hideDetails read={false} onToggle={() => {}} onOpen={() => {}}
  item={{ sender: 'PrivateName', title: 'PrivateName', address: mailAddress, subject: 'PrivateSubject', time: '10:00' }} />);
assert.doesNotMatch(hidden, /PrivateName|PrivateSubject|@studio/);
assert.match(hidden, /邮件标为已读/);
const mailboxToolbar = render(<MailboxListToolbar title="团队日历" count={218} unread={109} unreadOnly
  onUnreadChange={() => {}} onShowAll={() => {}} controls="vault-mailboxes"><input /></MailboxListToolbar>);
assert.match(mailboxToolbar, /团队日历.*218 个邮箱.*查看全部.*只看未读.*109.*<input/);
assert.match(mailboxToolbar, /aria-pressed="true"/);
assert.match(mailboxToolbar, /aria-controls="vault-mailboxes"/);
const accountPreview = render(<MailboxPreviewButton layout="account" rowId={8} aliasId={8} expanded onToggle={() => {}} />);
assert.match(accountPreview, /id="alias-preview-trigger-8"/);
assert.match(accountPreview, /aria-controls="latest-preview-8"/);
assert.match(history, /id="inbox-reader"/);
assert.doesNotMatch(history, /history-preview-trigger|预览邮件/);
console.log('PASS component rendering');

const originalFetch = globalThis.fetch;
try {
  const stop = new AbortController();
  let previewReads = 0;
  globalThis.fetch = async (url, options) => {
    const path = new URL(String(url), 'http://localhost');
    if (path.pathname.endsWith('/inbox')) {
      assert.equal(options?.cache, 'no-store');
      assert.equal(options?.signal, stop.signal);
      assert.equal(path.searchParams.get('after'), 'iPage==');
      assert.equal(path.searchParams.get('limit'), '1');
      return Response.json({ items: [], next_cursor: null, first_cursor: null });
    }
    assert.ok(path.pathname.endsWith('/messages/7'));
    assert.equal(path.searchParams.get('preview'), '1');
    assert.equal(path.searchParams.get('address'), mailAddress);
    previewReads++;
    return Response.json({ id: 7, address: mailAddress, alias_id: 23, text: 'preview', html: '' });
  };
  assert.deepEqual((await api.listInbox(allMail, null, stop.signal, 1, 'iPage==')).items, []);
  const readers = Array.from({ length: 100 }, () => mailCache.load(mailAddress, 7,
    signal => fetchPreviewContent(mailAddress, 7, signal, 23)));
  const batch = await Promise.all(readers);
  assert.equal(previewReads, 1);
  assert.throws(() => checkDetailTarget(batch[0].content.detail, mailAddress, 7, 24));
  mailCache.clearAll();
  console.log('PASS inbox preview sharing, privacy and arrival query');
  let inboxCalls = 0;
  const responses: (() => void)[] = [];
  globalThis.fetch = async (_url, options) => {
    assert.equal(options?.cache, 'no-store');
    ++inboxCalls;
    await new Promise<void>(done => responses.push(done));
    return Response.json({ items: [], first_cursor: null, next_cursor: null });
  };
  const stopOne = new AbortController();
  const calls128 = Array.from({ length: 128 }, (_, i) =>
    api.listInbox(allMail, null, i === 0 ? stopOne.signal : new AbortController().signal));
  const different = api.listInbox({ ...allMail, accountId: 9 }, null, stop.signal);
  stopOne.abort();
  assert.equal(inboxCalls, 2);
  responses.splice(0).forEach(resolve => resolve());
  const delivered = await Promise.allSettled([...calls128, different]);
  assert.equal(delivered[0].status, 'rejected');
  assert.ok(delivered.slice(1).every(item => item.status === 'fulfilled'));
  const revoked = api.listInbox(allMail, null, stop.signal);
  api.resetInboxScope();
  const fresh = api.listInbox(allMail, null, stop.signal);
  assert.equal(inboxCalls, 4);
  responses.splice(0).forEach(resolve => resolve());
  await assert.rejects(revoked, { name: 'AbortError' });
  await fresh;
  console.log('PASS concurrent inbox reads, independent abort, isolation and fresh snapshots');
  let calls = 0;
  globalThis.fetch = async (url, options) => {
    calls++;
    if (String(url).includes('/audit')) {
      const q = new URL(String(url), 'http://localhost').searchParams;
      assert.equal(q.get('offset'), '40');
      assert.equal(q.get('q'), '登录');
      assert.equal(q.get('result'), 'failure');
      return Response.json({ data: { filter_scope: 'all', items: [], pagination: { total: 45, limit: 40, offset: 40 } } });
    }
    assert.equal(JSON.parse(String(options?.body)).count, 1);
    const created = [{ alias: { address: 'test@example.com' }, token: 'excluded-field' }];
    return Response.json({ data: { count: 1, created } }, { headers: { 'X-Request-ID': 'demo-1' } });
  };
  const audit = await api.listAudit(40, 40, new URLSearchParams({ result: 'failure', q: '登录' }));
  assert.equal(audit.pagination.total, 45);
  assert.equal(audit.serverFiltered, true);
  const first = api.createRandomAliases(99, 1);
  await assert.rejects(api.createRandomAliases(99, 1), /已有生成任务/);
  assert.equal(await first, 1);
  assert.equal(getTasks()[0].requestId, 'demo-1');
  assert.ok(!JSON.stringify(getTasks()).includes('excluded-field'));
  const completed = render(<TasksPage />);
  assert.match(completed, /已生成 1 个邮箱/);
  assert.match(completed, /op-status-dot is-ok/);
  assert.match(completed, /data-slot="table-row"/);
  assert.doesNotMatch(completed, /excluded-field/);
  globalThis.fetch = async () => { calls++; throw new Error('lost response'); };
  await assert.rejects(api.createRandomAliases(99, 1), /避免重复生成/);
  assert.equal(getTasks()[0].state, 'verify');
  assert.match(render(<TasksPage />), /op-status-dot is-warn/);
  const update = startTask('批量标签', '4 个邮箱');
  update({ state: 'running', summary: '已处理 2 个', progress: { completed: 2, total: 4 } });
  const running = render(<TasksPage />);
  for (const name of ['全部 3 项', '进行中 1 项', '需处理 1 项', '已完成 1 项']) {
    assert.ok(running.includes(`aria-label="${name}"`), name);
  }
  assert.match(running, /aria-valuenow="2"/);
  assert.match(running, /aria-valuemax="4"/);
  assert.equal(calls, 3);
  globalThis.fetch = async () => Response.json({ data: { items: [] } });
  assert.equal((await api.listAudit()).serverFiltered, false);
  const stopLogs = new AbortController();
  let logSignal: AbortSignal | null | undefined;
  globalThis.fetch = async (_, init) => {
    logSignal = init?.signal;
    return Response.json({ data: { items: [] } });
  };
  await api.listLogs({ signal: stopLogs.signal });
  assert.ok(logSignal, 'log requests should forward cancellation');
  // Hold both endpoints open while a burst of subscribers mounts and some leave.
  let directoryCalls = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  globalThis.fetch = async url => {
    directoryCalls++;
    await gate;
    return Response.json(String(url).endsWith('/domains')
      ? { domains: [], mail_host: 'mx.example.com' }
      : { data: { items: [relayAccount] } });
  };
  const callers = Array.from({ length: 1000 }, () => new AbortController());
  const pendingReads = callers.map(({ signal }) =>
    Promise.all([api.listAccounts(signal), api.listDomains(signal)] as const)
  );
  assert.equal(directoryCalls, 2);
  const outcomes = Promise.allSettled(pendingReads);
  callers.forEach((controller, i) => { if (i % 4 === 0) controller.abort(); });
  release();
  const results = await outcomes;
  const cached = await pendingReads[1];
  results.forEach((result, i) => {
    if (i % 4 === 0) {
      assert.equal(result.status, 'rejected');
      assert.equal(result.reason.name, 'AbortError');
    } else {
      assert.equal(result.status, 'fulfilled');
      assert.equal(result.value[0], cached[0]);
      assert.equal(result.value[1], cached[1]);
    }
  });
  assert.equal(directoryCalls, 2);
  console.log('PASS 1000 directory pairs, 250 cancellations, 750 complete, 2 mock fetches');
  assert.equal(api.peekDirectory().accounts, cached[0]);
  assert.equal(api.peekDirectory().domains, cached[1]);
  await Promise.all([api.listAccounts(), api.listDomains()]);
  assert.equal(directoryCalls, 2);
  api.invalidateDirectory();
  assert.deepEqual(api.peekDirectory(), { accounts: undefined, domains: undefined });
  await api.listAccounts();
  assert.equal(directoryCalls, 3);
  api.resetSession();
  assert.equal(api.peekDirectory().accounts, undefined);
  assert.equal(getTasks().length, 0);
  console.log('PASS mock API contract and task history');
} finally {
  globalThis.fetch = originalFetch;
}
