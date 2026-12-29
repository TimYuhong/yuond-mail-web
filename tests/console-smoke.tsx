// Run via the esbuild command in docs/console-v4.md. All requests stay in memory.
import assert from 'node:assert/strict';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { MailStatLink, MailArtwork } from '../src/components/MailArtwork';
import { SenderMark } from '../src/components/SenderMark';
import { ConsoleStats } from '../src/components/ConsoleStats';
import { ConsoleRefresh } from '../src/components/ConsoleRefresh';
import { StatusPill } from '../src/components/MailBadges';
import { api } from '../src/lib/api';
import { TooltipProvider } from '../src/components/ui/tooltip';
import { BatchQuantity } from '../src/components/BatchGeneration';
import { OverviewDistribution } from '../src/components/OverviewDistribution';
import { accountSuffix, maskedRelayTarget, usesLocalRelay } from '../src/lib/format';
import type { Account } from '../src/lib/types';
import { getTasks, startTask } from '../src/lib/tasks';
import { ForwardingPage } from '../src/pages/ForwardingPage';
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
const mailboxFilters = render(<ConsoleStats label="筛选外部邮箱" controls="aliases-table-panel"
  value="all" onChange={() => {}} unit="" options={[
    { value: 'all', label: '全部', count: 0, art: <MailArtwork kind="stack" /> },
    { value: 'icloud', label: 'iCloud', count: '—' },
  ]} />);
assert.match(mailboxFilters, /aria-label="全部 0"/);
assert.match(mailboxFilters, /aria-label="iCloud"/);
assert.match(mailboxFilters, /data-sliding-segments/);
assert.match(mailboxFilters, /console-stat-tabs/);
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
const forwarding = render(<ForwardingPage />);
assert.match(forwarding, /搜索转发主号/);
assert.match(forwarding, /Maddy 转发/);
assert.equal(accountSuffix(account), 'example.com');
assert.equal(accountSuffix({ ...account, email_suffix: '@custom.example' }), 'custom.example');
const distribution = render(<OverviewDistribution external={2} vault={1} cloud={1} custom={2} loading={false} />);
assert.match(distribution, /aria-label="统计维度"/);
assert.match(distribution, /data-sliding-segments/);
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
console.log('PASS component rendering');

const originalFetch = globalThis.fetch;
try {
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
  api.resetSession();
  assert.equal(getTasks().length, 0);
  console.log('PASS mock API contract and task history');
} finally {
  globalThis.fetch = originalFetch;
}
