import React from 'react';
import { createRoot } from 'react-dom/client';
import { ThemeProvider } from 'next-themes';
import { MotionConfig } from 'motion/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Toaster } from '@/components/ui/sonner';
import { CursorFeedbackToast } from '@/design-system/patterns';
import { DarkCursorGlow } from './components/DarkCursorGlow';
import { AuthProvider } from './context/AuthContext';
import App from './App';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ThemeProvider attribute="class" defaultTheme="light" enableSystem>
      <MotionConfig reducedMotion="user">
        <TooltipProvider delayDuration={200}>
          <AuthProvider>
            <App />
            <DarkCursorGlow />
            <CursorFeedbackToast />
            <Toaster position="top-center" richColors />
          </AuthProvider>
        </TooltipProvider>
      </MotionConfig>
    </ThemeProvider>
  </React.StrictMode>
);
