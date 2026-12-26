import { createContext, useContext, useRef } from "react"

export const InboxFocusContext = createContext(null)

function opener(element) {
  const popup = element?.closest('[role="menu"], [data-slot="popover-content"]')
  if (!popup) return element
  const label = popup.getAttribute("aria-labelledby")
  return (label && document.getElementById(label)) ||
    (popup.id ? document.querySelector(`[aria-controls="${CSS.escape(popup.id)}"]`) : null)
}

// A menu can unmount before the dialog portal gets its autofocus event.
let activation = null
export function rememberOverlayTrigger(event) {
  const control = event.target.closest('button, a[href], [role="button"], [role^="menuitem"], [tabindex]')
  const target = opener(control)
  activation = target ? { target, time: performance.now() } : null
}

export function useOverlayFocus({ onOpenAutoFocus, onCloseAutoFocus }) {
  const inbox = useContext(InboxFocusContext)
  const inboxSheet = useRef(false)
  const previous = useRef(null)
  return {
    onOpenAutoFocus(event) {
      const recent = activation && performance.now() - activation.time < 1000 ? activation.target : null
      activation = null
      const panel = event.currentTarget
      const source = recent || opener(document.activeElement)
      // The loading, error and loaded sheets share one opener across Suspense.
      inboxSheet.current = !!inbox && panel.dataset.slot === "sheet-content" &&
        !source?.closest('[data-slot="sheet-content"][data-state="open"]:not([data-inbox-fallback])')
      if (inboxSheet.current) {
        inbox.current ??= source
        previous.current = inbox.current
      } else {
        previous.current = source
      }
      onOpenAutoFocus?.(event)
      if (!onOpenAutoFocus && !event.defaultPrevented && panel.querySelector("form") &&
          window.matchMedia("(max-width: 639px), (max-height: 500px)").matches) {
        event.preventDefault()
        panel.focus({ preventScroll: true })
      }
    },
    onCloseAutoFocus(event) {
      onCloseAutoFocus?.(event)
      if (event.defaultPrevented) return
      if (inboxSheet.current && inbox.current) {
        // Only the final close clears the shared opener in LazyInboxDrawer.
        event.preventDefault()
        return
      }
      const active = document.activeElement
      if (active !== document.body && !event.target.contains(active)) {
        event.preventDefault()
        return
      }
      const target = previous.current
      if (target?.isConnected && target !== document.body && !target.closest('[inert], [aria-hidden="true"]')) {
        target.focus({ preventScroll: true })
        if (document.activeElement === target) {
          event.preventDefault()
          return
        }
      }
      // Give Radix triggers and newly opened overlays priority.
      queueMicrotask(() => {
        if (document.activeElement === document.body && !document.querySelector('[role="dialog"][data-state="open"]')) {
          document.querySelector('header h1[tabindex="-1"]')?.focus({ preventScroll: true })
        }
      })
    },
  }
}
