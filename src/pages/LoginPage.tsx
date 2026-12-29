import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Eye, EyeOff, Loader2, LockKeyhole, Moon, Send, ShieldCheck, Sun, UserRound } from 'lucide-react';
import { useTheme } from 'next-themes';
import { toast } from 'sonner';
import { AnimatedThemeToggler } from '@/components/ui/animated-theme-toggler';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import { useAuthCore } from '../context/AuthContext';
import { ApiError } from '../lib/api';
import { detectAdminBase, maskAdminPrefix } from '../lib/runtime';
import { LoginBackdrop } from './LoginBackdrop';
import { LoginPost, PostageStamp } from './LoginPost';
import './login-post.css';

function AppearanceButton() {
  const { resolvedTheme, setTheme } = useTheme();
  const reducedMotion = usePrefersReducedMotion();
  const dark = resolvedTheme === 'dark';
  const label = dark ? '切换到浅色模式' : '切换到深色模式';
  if (!reducedMotion) {
    return (
      <AnimatedThemeToggler
        className="ym-theme"
        title={label}
        aria-label={label}
        theme={dark ? 'dark' : 'light'}
        onThemeChange={(next) => setTheme(next)}
      />
    );
  }
  const Icon = dark ? Sun : Moon;
  return (
    <button type="button" className="ym-theme" title={label} aria-label={label}
      onClick={() => setTheme(dark ? 'light' : 'dark')}>
      <Icon size={18} strokeWidth={1.7} aria-hidden="true" />
    </button>
  );
}

function loginError(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 401) return '用户名或密码有误，请检查后重试。';
    if (error.status === 429) return '登录尝试过于频繁，请稍后再试。';
    if (error.status >= 500) return '邮局暂时无法响应，请稍后重试。';
  }
  if (error instanceof TypeError) return '无法连接邮局，请检查网络后重试。';
  return error instanceof Error && error.message ? error.message : '登录失败，请重试。';
}

export function LoginPage() {
  const { login } = useAuthCore();
  const pending = useRef(false);
  const username = useRef<HTMLInputElement>(null);
  const password = useRef<HTMLInputElement>(null);
  const summary = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errors, setErrors] = useState<{ username?: string; password?: string; request?: string }>({});
  const missingBoth = !!errors.username && !!errors.password;

  // Only move focus on submission, after the associated error text is mounted.
  const focusOnError = useRef(false);
  useLayoutEffect(() => {
    if (!focusOnError.current) return;
    focusOnError.current = false;
    const target = missingBoth ? summary : errors.username ? username : password;
    target.current?.focus();
  }, [errors, missingBoth]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current || !username.current || !password.current) return;
    const account = username.current.value;
    const secret = password.current.value;
    if (!account.trim() || !secret) {
      focusOnError.current = true;
      setErrors({
        username: account.trim() ? undefined : '请输入用户名',
        password: secret ? undefined : '请输入密码',
      });
      return;
    }
    pending.current = true;
    setSubmitting(true);
    setVisible(false);
    setErrors({});
    try {
      await login(account, secret);
      toast.success('登录成功');
    } catch (err) {
      pending.current = false;
      setSubmitting(false);
      focusOnError.current = true;
      setErrors({ request: loginError(err) });
    }
  }

  return (
    <main className="ym-login">
      <LoginBackdrop />
      <LoginPost />
      <div className="ym-desk">
        <PostageStamp />
        <form className="ym-form" aria-labelledby="ym-title" aria-busy={submitting} onSubmit={handleSubmit} noValidate>
          <header className="ym-intro">
            <h1 id="ym-title">管理员登录</h1>
            {missingBoth ? (
              <div className="ym-summary" tabIndex={-1} ref={summary} role="group" aria-label="有两项需要填写">
                请填写
                <button type="button" onClick={() => username.current?.focus()}>用户名</button>
                和
                <button type="button" onClick={() => password.current?.focus()}>密码</button>
              </div>
            ) : (
              <p>管理隐私邮箱，收取验证码</p>
            )}
          </header>
          <div className="ym-field">
            <label htmlFor="login-username">用户名</label>
            <div className="ym-control">
              <UserRound aria-hidden="true" size={18} />
              <input ref={username} id="login-username" name="username" required
                defaultValue="admin" autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false}
                placeholder="请输入用户名" readOnly={submitting}
                aria-invalid={!!errors.username} aria-describedby={errors.username ? 'ym-user-error' : undefined}
                onChange={() => { if (errors.username || errors.request) setErrors({ password: errors.password }); }} />
            </div>
            <div className="ym-feedback">
              {errors.username && <p id="ym-user-error" role={missingBoth ? undefined : 'alert'}>{errors.username}</p>}
            </div>
          </div>
          <div className="ym-field">
            <label htmlFor="login-password">密码</label>
            <div className="ym-control">
              <LockKeyhole aria-hidden="true" size={18} />
              <input ref={password} id="login-password" name="password" type={visible ? 'text' : 'password'}
                required autoComplete="current-password" autoCapitalize="none" autoCorrect="off" spellCheck={false}
                placeholder="请输入密码" readOnly={submitting}
                aria-invalid={!!errors.password} aria-describedby={errors.password ? 'ym-pass-error' : errors.request ? 'ym-request-error' : undefined}
                onChange={() => { if (errors.password || errors.request) setErrors({ username: errors.username }); }} />
              <button type="button" disabled={submitting} aria-label={visible ? '隐藏密码' : '显示密码'}
                aria-controls="login-password" aria-pressed={visible} onMouseDown={event => event.preventDefault()} onClick={() => setVisible(value => !value)}>
                {visible ? <EyeOff size={18} aria-hidden="true" /> : <Eye size={18} aria-hidden="true" />}
              </button>
            </div>
            <div className="ym-feedback">
              {errors.password && <p id="ym-pass-error" role={missingBoth ? undefined : 'alert'}>{errors.password}</p>}
              {errors.request && <p id="ym-request-error" role="alert">{errors.request}</p>}
            </div>
          </div>
          <button className="ym-submit ts-button" type="submit" disabled={submitting} aria-live="polite">
            {submitting ? <>正在登录…<Loader2 size={17} className="motion-safe:animate-spin" aria-hidden="true" /></>
              : <>登录控制台<Send size={17} aria-hidden="true" /></>}
          </button>
        </form>
        <footer className="ym-receipt">
          <div className="ym-entry">
            <ShieldCheck size={15} aria-hidden="true" />
            管理入口 <code translate="no">{maskAdminPrefix(detectAdminBase())}</code>
          </div>
          <AppearanceButton />
        </footer>
      </div>
    </main>
  );
}
