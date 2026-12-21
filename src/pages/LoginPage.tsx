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
import { useAuth } from '../context/AuthContext';
import { detectAdminBase, maskAdminPrefix } from '../lib/runtime';

export function LoginPage() {
  const { login } = useAuth();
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
      className="relative flex min-h-dvh flex-col items-center justify-center px-4 py-12"
      style={{ backgroundColor: 'var(--ds-surface-page)' }}
    >
      <div className="fixed top-4 right-4 z-10">
        {reducedMotion ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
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
            className="inline-flex size-9 cursor-pointer items-center justify-center rounded-[var(--ds-radius-control)] border border-[var(--ds-border-default)] bg-[var(--ds-surface-card)] text-[var(--ds-text-subtle)] transition-colors hover:bg-[var(--ds-surface-hover)]"
          />
        )}
      </div>

      <BlurFade duration={0.3} offset={4} blur="3px" className="w-full max-w-[400px]">
        <div className="mb-6 flex flex-col items-center text-center">
          <div
            className="mb-4 grid size-11 place-items-center rounded-[var(--ds-radius-card)]"
            style={{
              backgroundColor: 'var(--ds-text-primary)',
              color: 'var(--ds-text-inverse)',
            }}
          >
            <Mail className="size-5" strokeWidth={1.7} />
          </div>
          <p
            className="text-[length:var(--ds-font-xs)] font-semibold tracking-[0.14em] uppercase"
            style={{ color: 'var(--ds-text-muted)' }}
          >
            ＊ Yuond / Private Mail
          </p>
          <h1 className="mt-1.5 text-2xl font-bold tracking-tight">管理后台</h1>
        </div>

        <Card className="relative overflow-hidden py-6">
          {!reducedMotion ? (
            <BorderBeam
              size={96}
              duration={10}
              borderWidth={1.4}
              colorFrom="var(--ds-accent-teal)"
              colorTo="var(--ds-border-hover)"
            />
          ) : null}
          <CardHeader className="pb-1">
            <CardTitle className="text-base">管理员登录</CardTitle>
            <CardDescription className="tabular-nums">
              入口路径：{maskAdminPrefix(detectAdminBase())}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="space-y-1.5">
                <label
                  htmlFor="login-username"
                  className="text-xs font-medium"
                  style={{ color: 'var(--ds-text-subtle)' }}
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
                  className="text-xs font-medium"
                  style={{ color: 'var(--ds-text-subtle)' }}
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
                  className="rounded-[var(--ds-radius-control)] border px-3 py-2 text-xs font-medium"
                  style={{
                    backgroundColor: 'var(--ds-status-danger-soft)',
                    borderColor: 'var(--ds-status-danger-border)',
                    color: 'var(--ds-status-danger-text)',
                  }}
                >
                  {error}
                </p>
              ) : null}

              <Button type="submit" disabled={submitting} className="w-full" size="lg">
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
