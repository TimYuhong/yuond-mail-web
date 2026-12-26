import { useRef, useState, type FormEvent } from 'react';
import { ArrowRight, Eye, EyeOff, KeyRound, Loader2, Moon, Sun, UserRound } from 'lucide-react';
import { useTheme } from 'next-themes';
import { toast } from 'sonner';
import { AnimatedThemeToggler } from '@/components/ui/animated-theme-toggler';
import usePrefersReducedMotion from '@/lib/usePrefersReducedMotion';
import { useAuthCore } from '../context/AuthContext';
import { detectAdminBase, maskAdminPrefix } from '../lib/runtime';
import { YuondMark } from '@/components/YuondMark';
import { LoginBackdrop } from './LoginBackdrop';
import { LoginPost } from './LoginPost';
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

export function LoginPage() {
  const { login } = useAuthCore();
  const pending = useRef(false);
  const username = useRef<HTMLInputElement>(null);
  const password = useRef<HTMLInputElement>(null);
  const [visible, setVisible] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errors, setErrors] = useState<{ username?: string; password?: string; request?: string }>({});

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current || !username.current || !password.current) return;
    const account = username.current.value;
    const secret = password.current.value;
    if (!account.trim() || !secret) {
      setErrors({
        username: account.trim() ? undefined : '请输入管理员用户名',
        password: secret ? undefined : '请输入密码',
      });
      (!account.trim() ? username : password).current?.focus();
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
      setErrors({ request: err instanceof Error && err.message ? err.message : '登录失败，请重试' });
      password.current?.focus();
    }
  }

  return (
    <main className="ym-login">
      <LoginBackdrop />
      <div className="ym-scroll">
        <div className="ym-spread" data-sending={submitting}>
          <header className="ym-masthead">
            <div className="ym-brand" translate="no">
              <YuondMark size={34} />
              Yuond Mail
            </div>
            <AppearanceButton />
          </header>
          <LoginPost />
          <form className="ym-form" aria-labelledby="ym-title" onSubmit={handleSubmit} noValidate>
            <h1 id="ym-title">管理员登录</h1>
            <div className="ym-field">
              <label htmlFor="login-username">用户名</label>
              <div className="ym-control">
                <UserRound aria-hidden="true" size={17} />
                <input ref={username} id="login-username" name="username" required
                  defaultValue="admin" autoComplete="username" autoCapitalize="none" spellCheck={false}
                  placeholder={errors.username ? '' : '请输入用户名…'} readOnly={submitting}
                  aria-invalid={!!errors.username} aria-describedby={errors.username ? 'ym-user-error' : undefined}
                  onChange={() => setErrors(prev => ({ password: prev.password }))} />
              </div>
              <div className="ym-feedback">
                {errors.username && <p id="ym-user-error" role="alert">{errors.username}</p>}
              </div>
            </div>
            <div className="ym-field">
              <label htmlFor="login-password">密码</label>
              <div className="ym-control">
                <KeyRound aria-hidden="true" size={17} />
                <input ref={password} id="login-password" name="password" type={visible ? 'text' : 'password'}
                  required autoComplete="current-password" autoCapitalize="none" spellCheck={false}
                  placeholder={errors.password ? '' : '请输入密码…'} readOnly={submitting}
                  aria-invalid={!!errors.password} aria-describedby={errors.password ? 'ym-pass-error' : errors.request ? 'ym-request-error' : undefined}
                  onChange={() => setErrors(prev => ({ username: prev.username }))} />
                <button type="button" disabled={submitting} aria-label={visible ? '隐藏密码' : '显示密码'}
                  aria-controls="login-password" onClick={() => setVisible(value => !value)}>
                  {visible ? <EyeOff size={18} aria-hidden="true" /> : <Eye size={18} aria-hidden="true" />}
                </button>
              </div>
              <div className="ym-feedback">
                {errors.password && <p id="ym-pass-error" role="alert">{errors.password}</p>}
                {errors.request && <p id="ym-request-error" role="alert">{errors.request}</p>}
              </div>
            </div>
            <button className="ym-submit" type="submit" disabled={submitting} aria-live="polite">
              {submitting ? <>正在登录…<Loader2 size={17} className="motion-safe:animate-spin" aria-hidden="true" /></>
                : <>登录控制台<ArrowRight size={17} aria-hidden="true" /></>}
            </button>
            <div className="ym-entry">管理入口 <code translate="no">{maskAdminPrefix(detectAdminBase())}</code></div>
          </form>
        </div>
      </div>
    </main>
  );
}
