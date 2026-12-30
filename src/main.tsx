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
  return <MotionConfig reducedMotion={quiet ? 'always' : 'user'}>{children}</MotionConfig>;
}

// Keep the boot fallback (and its one-shot retry) for a missing shell CSS.
// Deferred module scripts run after the document's blocking stylesheets.
if (!document.head.querySelector('link[rel="stylesheet"][data-load-failed]')) {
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
}
