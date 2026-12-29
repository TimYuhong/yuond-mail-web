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

// Some mobile browsers shrink the visual viewport, but leave 100dvh behind
// the keyboard. Keep the panel in the visible area without changing zoom.
function trackViewport(panel) {
  const viewport = window.visualViewport
  if (!viewport || panel.matches(".inbox-drawer-r51")) return

  let frame = 0
  let revealFrame = 0
  let previousHeight = 0
  let previousTop = 0

  // Wait for the new panel bounds to be painted. Calling scrollIntoView
  // after each CSS write forces layout throughout the keyboard animation.
  const reveal = () => {
    if (revealFrame || !previousHeight) return
    revealFrame = requestAnimationFrame(() => {
      revealFrame = 0
      const field = document.activeElement
      if (!previousHeight || panel.dataset.state === "closed") return
      if (frame) return reveal()
      if (panel.contains(field) && field.matches("input, textarea")) {
        field.scrollIntoView({ block: "nearest", inline: "nearest" })
      }
    })
  }
  const resize = () => {
    frame = 0
    if (panel.dataset.state === "closed") return
    const { height, offsetTop, scale } = viewport
    if (scale !== 1 || height >= window.innerHeight - 1) {
      if (!previousHeight) return
      previousHeight = previousTop = 0
      panel.style.removeProperty("--overlay-height")
      panel.style.removeProperty("--overlay-top")
      panel.style.removeProperty("--overlay-center")
      return
    }
    if (height !== previousHeight || previousTop !== offsetTop) {
      previousHeight = height
      previousTop = offsetTop
      panel.style.setProperty("--overlay-height", height + "px")
      panel.style.setProperty("--overlay-top", offsetTop + "px")
      panel.style.setProperty("--overlay-center", (offsetTop + height / 2) + "px")
      reveal()
    }
  }
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(resize)
  }

  resize()
  viewport.addEventListener("resize", schedule)
  viewport.addEventListener("scroll", schedule)
  panel.addEventListener("focusin", reveal)
  return () => {
    viewport.removeEventListener("resize", schedule)
    viewport.removeEventListener("scroll", schedule)
    panel.removeEventListener("focusin", reveal)
    cancelAnimationFrame(frame)
    cancelAnimationFrame(revealFrame)
  }
}

export function useOverlayFocus({ onOpenAutoFocus, onCloseAutoFocus, onEscapeKeyDown }) {
  const inbox = useContext(InboxFocusContext)
  const inboxSheet = useRef(false)
  const previous = useRef(null)
  const currentPanel = useRef(null)
  return {
    onEscapeKeyDown(event) {
      if (event.isComposing || event.keyCode === 229) event.preventDefault()
      else onEscapeKeyDown?.(event)
    },
    onOpenAutoFocus(event) {
      const recent = activation && performance.now() - activation.time < 1000 ? activation.target : null
      activation = null
      const panel = event.currentTarget
      currentPanel.current?.stop?.()
      currentPanel.current = { panel, stop: trackViewport(panel) }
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
          window.matchMedia("(max-width: 639px), (max-height: 500px), (pointer: coarse)").matches) {
        event.preventDefault()
        panel.focus({ preventScroll: true })
      }
    },
    onCloseAutoFocus(event) {
      // Radix dispatches the close event after unmount. A rapid reopen may
      // have already claimed viewport tracking and focus for a different node.
      if (currentPanel.current && currentPanel.current.panel !== event.target) {
        event.preventDefault()
        return
      }
      currentPanel.current?.stop?.()
      currentPanel.current = null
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
