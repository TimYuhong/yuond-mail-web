import { useSyncExternalStore } from 'react';

export type TaskState = 'running' | 'done' | 'failed' | 'verify';
export type Task = {
  id: number;
  title: string;
  subject: string;
  started: number;
  state: TaskState;
  summary: string;
  requestId?: string;
  addresses?: string[];
  progress?: { completed: number; total: number };
};

let nextId = 0;
let tasks: Task[] = [];
// Store only a bounded, allow-listed receipt in this tab. Never serialize Task:
// subjects, free-form responses and generated addresses stay in memory.
const titles = ['随机生成邮箱', '批量修改标签', '检测 MX', '切换 Maddy 转发'];
const archiveKey = 'yuond:task-receipts:1';
let scope = '';
let generation = 0;
let queued = false;
function discardArchive() {
  try { sessionStorage.removeItem(archiveKey); } catch { /* Storage may be disabled. */ }
}

function saveReceipts() {
  if (!scope || queued) return;
  queued = true;
  queueMicrotask(() => {
    queued = false;
    if (!scope) return;
    const rows = tasks.slice(0, 30).map(({ title, id, started, state }) =>
      [titles.indexOf(title), id, started, state]);
    try { sessionStorage.setItem(archiveKey, JSON.stringify({ scope, rows })); }
    catch { discardArchive(); }
  });
}

// Called after the server confirms a new session. A changed session, a denied
// storage API or an invalid archive must not block the console or restore data.
export async function restoreTaskSession(username: string, expiresAt: string) {
  const current = ++generation;
  scope = '';
  if (!username || !(Date.parse(expiresAt) > Date.now())) return discardArchive();
  try {
    const key = JSON.stringify([location.pathname, username, expiresAt]);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
    if (generation !== current) return;
    scope = btoa(String.fromCharCode(...new Uint8Array(digest)));
    const raw = sessionStorage.getItem(archiveKey);
    if (!raw || raw.length > 4096) return discardArchive();
    const stored = JSON.parse(raw);
    if (stored?.scope !== scope || !Array.isArray(stored.rows)) return discardArchive();
    const seen = new Set(tasks.map(t => t.id));
    const restored: Task[] = [];
    for (const row of stored.rows.slice(0, 30)) {
      if (!Array.isArray(row)) continue;
      const [kind, id, started, state] = row;
      if (!Number.isInteger(kind) || !titles[kind] || !Number.isSafeInteger(id) || id < 1 ||
          id > 1e9 || seen.has(id) || !Number.isSafeInteger(started) || started <= 0 ||
          started > Date.now() || !['running', 'done', 'failed', 'verify'].includes(state)) continue;
      seen.add(id);
      nextId = Math.max(nextId, id);
      restored.push({
        title: titles[kind], id, started, subject: '历史摘要',
        state: state === 'running' ? 'verify' : state,
        summary: state === 'done' ? '已完成' : state === 'failed' ? '执行失败' : '请核对执行结果，避免重复提交',
      });
    }
    tasks = [...tasks, ...restored].filter((task, index) => index < 30 || task.state === 'running');
    emit();
  } catch { discardArchive(); }
  finally { if (generation === current && tasks.length) saveReceipts(); }
}

const counts = new Map<string, string>();
const pendingBatches = new Map<number, symbol>();

// A route change may unmount the original form while its POST is in flight.
export function reserveBatch(accountId: number) {
  if (pendingBatches.has(accountId)) throw new Error('该主号已有生成任务，请到任务中心查看进度。');
  const token = Symbol();
  pendingBatches.set(accountId, token);
  return () => {
    if (pendingBatches.get(accountId) === token) pendingBatches.delete(accountId);
  };
}
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function emit() { listeners.forEach(listener => listener()); }

export function clearTaskSession() {
  generation++;
  scope = '';
  discardArchive();
  tasks = [];
  counts.clear();
  pendingBatches.clear();
  emit();
}

export function useRandomCount(id: string) {
  const count = useSyncExternalStore(subscribe, () => counts.get(id) ?? '5', () => '5');
  return [count, (value: string) => { counts.set(id, value); emit(); }] as const;
}

export function getTasks() { return tasks; }
export function useTasks() { return useSyncExternalStore(subscribe, getTasks, getTasks); }

export function needsAttention(item: Task) {
  return item.state === 'failed' || item.state === 'verify';
}

export function useAttentionCount() {
  const count = () => tasks.filter(needsAttention).length;
  return useSyncExternalStore(subscribe, count, () => 0);
}

export function startTask(title: string, subject: string) {
  const id = ++nextId;
  const task: Task = { id, title, subject, started: Date.now(), state: 'running', summary: '正在提交…' };
  tasks = [task, ...tasks.filter((item, index) => index < 29 || item.state === 'running')];
  saveReceipts();
  emit();
  // Never insert a late response after sign-out.
  return (result: Pick<Task, 'state' | 'summary' | 'requestId' | 'addresses' | 'progress'>) => {
    const previous = tasks.find(item => item.id === id);
    if (!previous || previous.state !== 'running') return;
    tasks = tasks.map(item => item.id === id ? { ...item, ...result } : item)
      .filter((item, index) => index < 30 || item.state === 'running');
    if (result.state !== previous.state) saveReceipts();
    emit();
  };
}

// The creation API can include access credentials. Project only the address.
export function batchReceipt(data: { created?: unknown[]; aliases?: unknown[]; items?: unknown[]; count?: number } | null) {
  const rows = [data?.aliases, data?.created, data?.items].find(rows => Array.isArray(rows) && rows.length);
  const addresses: string[] = [];
  for (const row of rows ?? []) {
    if (!row || typeof row !== 'object') continue;
    const alias = 'alias' in row ? row.alias : row;
    if (alias && typeof alias === 'object' && 'address' in alias && typeof alias.address === 'string') {
      addresses.push(alias.address);
    }
  }
  if (rows && data?.count !== undefined && rows.length !== data.count) throw new Error('生成数量不一致');
  const count = rows?.length ?? data?.count;
  if (!count || !Number.isInteger(count) || count < 1) throw new Error('缺少生成结果');
  return { count, addresses };
}
