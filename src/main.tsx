import React from 'react';
import { createRoot } from 'react-dom/client';
import { ThemeProvider } from 'next-themes';
import { MotionConfig } from 'motion/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Toaster } from '@/components/ui/sonner';
import CursorFeedbackToast from '@/design-system/patterns/CursorFeedbackToast.jsx';
import { DarkCursorGlow } from './components/DarkCursorGlow';
import { AuthProvider } from './context/AuthContext';
import App from './App';
import './index.css';
import './styles/console-refinement.css';
import { useQuietMotion } from './lib/quietMotion';

function ConsoleMotion({ children }: React.PropsWithChildren) {
  const quiet = useQuietMotion();
  React.useEffect(() => {
    const sync = () => document.documentElement.toggleAttribute('data-page-hidden', document.hidden);
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, []);
  return <MotionConfig reducedMotion={quiet ? 'always' : 'user'}>{children}</MotionConfig>;
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ThemeProvider attribute="class" defaultTheme="light" enableSystem>
      <ConsoleMotion>
        <TooltipProvider delayDuration={200}>
          <AuthProvider>
            <App />
            <DarkCursorGlow />
            <CursorFeedbackToast />
            <Toaster position="top-center" richColors />
          </AuthProvider>
        </TooltipProvider>
      </ConsoleMotion>
    </ThemeProvider>
  </React.StrictMode>
);
