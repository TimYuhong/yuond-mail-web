import React, { useState } from 'react';
import { ArrowRight, Loader2, Mail, Moon, Sun } from 'lucide-react';
import { useTheme } from 'next-themes';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { BlurFade } from '@/components/ui/blur-fade';
import { BorderBeam } from '@/components/ui/border-beam';
import { AnimatedThemeToggler } from '@/components/ui/animated-theme-toggler';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import { useAuthCore } from '../context/AuthContext';
import { detectAdminBase, maskAdminPrefix } from '../lib/runtime';

export function LoginPage() {
  const { login } = useAuthCore();
  const { resolvedTheme, setTheme } = useTheme();
  const reducedMotion = usePrefersReducedMotion();
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password) {
      setError('请输入管理员密码');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      await login(username, password);
      toast.success('登录成功');
    } catch (err) {
      setError(err instanceof Error ? err.message : '登录失败');
      setSubmitting(false);
    }
  };

  return (
    <div
      className="relative flex min-h-dvh flex-col items-center justify-center px-4 py-6 sm:py-10"
      style={{ backgroundColor: 'var(--op-canvas)' }}
    >
      <div className="fixed top-3 right-3 z-10 sm:top-4 sm:right-4">
        {reducedMotion ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                onClick={() => setTheme(resolvedTheme === 'dark' ? 'light' : 'dark')}
                aria-label="切换明暗主题"
              >
                {resolvedTheme === 'dark' ? (
                  <Sun className="size-4" strokeWidth={1.7} />
                ) : (
                  <Moon className="size-4" strokeWidth={1.7} />
                )}
              </Button>
            </TooltipTrigger>
            <TooltipContent>切换明暗主题</TooltipContent>
          </Tooltip>
        ) : (
          <AnimatedThemeToggler
            theme={resolvedTheme === 'dark' ? 'dark' : 'light'}
            onThemeChange={(next) => setTheme(next)}
            aria-label="切换明暗主题"
            title="切换明暗主题"
            className="inline-flex size-8 cursor-pointer items-center justify-center rounded-[8px] border border-[var(--op-border)] bg-[var(--op-sheet)] text-[var(--op-text-2)] shadow-[var(--op-shadow-card)] transition-colors hover:bg-[var(--op-recessed)] hover:text-[var(--op-text-1)]"
          />
        )}
      </div>

      <BlurFade duration={0.28} offset={4} blur="3px" className="w-full max-w-[380px]">
        <div className="mb-5 flex items-center justify-center gap-2.5">
          <div
            className="grid size-8 shrink-0 place-items-center rounded-[8px] shadow-[0_1px_2px_rgba(15,17,21,0.16)]"
            style={{
              backgroundColor: 'var(--op-text-1)',
              color: 'var(--op-sheet)',
            }}
          >
            <Mail className="size-4" strokeWidth={1.8} />
          </div>
          <span
            className="text-[14px] font-semibold tracking-[-0.015em]"
            style={{ color: 'var(--op-text-1)' }}
          >
            Yuond Mail
          </span>
          <span
            className="rounded-[5px] px-1.5 py-0.5 text-[10px] font-semibold tracking-[0.06em] uppercase"
            style={{
              backgroundColor: 'var(--op-nav-hover-bg)',
              color: 'var(--op-text-3)',
            }}
          >
            CONSOLE
          </span>
        </div>

        <Card className="op-card yuond-login-card relative gap-4 overflow-hidden py-5 sm:py-6">
          {!reducedMotion ? (
            <BorderBeam
              size={88}
              duration={12}
              borderWidth={1.25}
              colorFrom="var(--op-accent)"
              colorTo="var(--op-border-strong)"
            />
          ) : null}
          <CardHeader className="gap-1 px-5 pb-0 sm:px-6">
            <CardTitle className="text-[15px] leading-tight">
              <h1 className="text-[15px] font-semibold tracking-[-0.01em] text-[var(--op-text-1)]">
                管理员登录
              </h1>
            </CardTitle>
            <CardDescription
              className="text-[12px] tabular-nums"
              style={{ color: 'var(--op-text-3)' }}
            >
              入口：{maskAdminPrefix(detectAdminBase())}
            </CardDescription>
          </CardHeader>
          <CardContent className="px-5 sm:px-6">
            <form onSubmit={handleSubmit} className="space-y-3.5">
              <div className="space-y-1.5">
                <label
                  htmlFor="login-username"
                  className="text-[12px] font-medium"
                  style={{ color: 'var(--op-text-2)' }}
                >
                  用户名
                </label>
                <Input
                  id="login-username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  autoComplete="username"
                  placeholder="admin"
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="login-password"
                  className="text-[12px] font-medium"
                  style={{ color: 'var(--op-text-2)' }}
                >
                  密码
                </label>
                <Input
                  id="login-password"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="current-password"
                  placeholder="请输入管理员密码"
                  autoFocus
                />
              </div>

              {error ? (
                <p
                  role="alert"
                  className="rounded-[8px] border px-3 py-2 text-[12px] font-medium"
                  style={{
                    backgroundColor: 'var(--ds-status-danger-soft)',
                    borderColor: 'var(--ds-status-danger-border)',
                    color: 'var(--ds-status-danger-text)',
                  }}
                >
                  {error}
                </p>
              ) : null}

              <Button type="submit" disabled={submitting} className="w-full" size="default">
                {submitting ? (
                  <>
                    <Loader2 className="size-4 animate-spin" strokeWidth={1.7} />
                    正在登录…
                  </>
                ) : (
                  <>
                    登录控制台
                    <ArrowRight className="size-4" strokeWidth={1.7} />
                  </>
                )}
              </Button>
            </form>
          </CardContent>
        </Card>
      </BlurFade>
    </div>
  );
}
