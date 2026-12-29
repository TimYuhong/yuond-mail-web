import { useLocation, useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { useRandomCount } from '../lib/tasks';
import { parseStrictPositiveInt } from '../lib/format';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';

export function useBatchGeneration(accountId: string) {
  const [raw, setRaw] = useRandomCount(accountId);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const amount = parseStrictPositiveInt(raw, 1, 1000);
  const report = (created: number) => {
    toast.success(`已生成 ${created} 个邮箱`, pathname === '/tasks' ? undefined : {
      action: { label: '查看任务', onClick: () => navigate('/tasks') },
    });
  };
  return { raw, setRaw, amount, report };
}

type QuantityProps = {
  id: string;
  value: string;
  onChange: (value: string) => void;
  errorId?: string;
};

export function BatchQuantity({ id, value, onChange, errorId }: QuantityProps) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <label htmlFor={id} className="text-xs font-medium whitespace-nowrap text-[var(--op-text-2)]">
        生成数量
      </label>
      <Input id={id} type="number" inputMode="numeric" min={1} max={1000} required
        aria-invalid={Boolean(errorId)} aria-describedby={errorId} value={value}
        onChange={(event) => onChange(event.target.value)}
        className="h-8 w-24 text-[12.5px] tabular-nums" />
      <div className="flex gap-1" role="group" aria-label="快捷填入数量">
        {[5, 10, 50].map((count) => (
          <Button key={count} type="button" variant="outline" size="xs" className="h-8 min-w-8 tabular-nums"
            aria-label={`填入 ${count} 个`} onClick={() => onChange(String(count))}>
            {count}
          </Button>
        ))}
      </div>
    </div>
  );
}
