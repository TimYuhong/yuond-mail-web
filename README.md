# Yuond Mail Web Admin

完整服务端源码、配置模板和版本对应关系见 [mail-stack](mail-stack/README.md)。根目录仍是当前 React 管理端，`deploy/uapi-mail-viewer` 保留了早期增量补丁，完整源码已经包含这些功能。

React 19 + Vite + Tailwind CSS v4 admin console built strictly on top of original **TimYu'ui V1.2** components and `--ds-*` tokens from `my-design-system`.

## Features

- Runtime dynamic admin prefix detection from `window.location.pathname` (zero private paths, domains, or credentials stored in the repository)
- Light / Dark dual-track theming via `AnimatedThemeToggler` and `tokens.css`
- Original `my-design-system` shell: `FloatingSidebar`, `CommandCombobox` (`Ctrl/Cmd + K`), `NotificationPopover`, `Sheet`, `CursorFeedbackToast`, `Toaster`
- Full admin parity: Overview KPIs (`StatKpiCard` + `NumberTicker` + `MagicCard`), All Aliases (filter via `JellyRadio`, search, paginate, SSE live unread, copy OTP/view short links, batch export/copy/delete, rotate credentials), Self-Use Vault (grouped directory by purpose note / main account + drill-in batch delete), Accounts (custom domain one-click onboarding + iCloud add/edit + Apple 2FA + random batch aliases), Audit log, and Settings.

## Development

```bash
npm install
npm run build
```

For local proxying, copy `.env.example` to `.env.local` and supply your own private target.
