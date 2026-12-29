// Run via the esbuild command in docs/console-v4.md. All requests stay in memory.
import assert from 'node:assert/strict';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { api } from '../src/lib/api';
import { getTasks } from '../src/lib/tasks';
import { TasksPage } from '../src/pages/TasksPage';
import { OverviewTrend } from '../src/components/OverviewTrend';
import { AuditPage } from '../src/pages/AuditPage';
import { DesignPreferences } from '../src/components/DesignPreferences';

const render = (element: ReactElement) => renderToStaticMarkup(<MemoryRouter>{element}</MemoryRouter>);
assert.match(render(<TasksPage />), /暂无任务/);
assert.match(render(<DesignPreferences />), /减少动效/);
assert.match(render(<AuditPage />), /筛选审计记录/);
for (const scale of [0, 1]) {
  const data = {
    as_of: 1730000000,
    daily: Array(7).fill(1),
    hourly: Array.from({ length: 24 }, (_, i) => i * scale),
  };
  const html = render(<OverviewTrend data={data} loading={false} error={null} onRetry={() => {}} />);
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
  assert.match(render(<TasksPage />), /已生成 1 个邮箱/);
  globalThis.fetch = async () => { calls++; throw new Error('lost response'); };
  await assert.rejects(api.createRandomAliases(99, 1), /避免重复生成/);
  assert.equal(getTasks()[0].state, 'verify');
  assert.equal(calls, 3);
  globalThis.fetch = async () => Response.json({ data: { items: [] } });
  assert.equal((await api.listAudit()).serverFiltered, false);
  api.resetSession();
  assert.equal(getTasks().length, 0);
  console.log('PASS mock API contract and task history');
} finally {
  globalThis.fetch = originalFetch;
}
