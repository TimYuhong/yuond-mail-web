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
  emit();
  // Never insert a late response after sign-out.
  return (result: Pick<Task, 'state' | 'summary' | 'requestId' | 'addresses' | 'progress'>) => {
    if (!tasks.some(item => item.id === id)) return;
    tasks = tasks.map(item => item.id === id ? { ...item, ...result } : item)
      .filter((item, index) => index < 30 || item.state === 'running');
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
