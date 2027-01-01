"use client";
import React, { useCallback, useEffect, useRef } from "react"
import {
  cancelFrame,
  frame,
  motion,
  useMotionTemplate,
  useMotionValue,
} from "motion/react"

import { cn } from "@/lib/utils"

// 内圈染色层：只做极淡柔光提示，不参与边框；gradientOpacity=0 时整层不出现
const INNER_TINT_OPACITY = 0.06

/**
 * 指针聚光卡片：外层边框恒为中性色，聚光与染色只画在边线以内并裁剪到圆角。
 *
 * @param {Object} props
 * @param {import('react').ReactNode} props.children
 * @param {string} [props.className]
 * @param {number} [props.gradientSize=200] 内部聚光半径（px）
 * @param {string} [props.gradientColor] 内部聚光主色
 * @param {number} [props.gradientOpacity=0.8] 内部聚光不透明度；为 0 时聚光与内圈柔光都不出现
 * @param {string} [props.gradientFrom] 内部柔光起始色
 * @param {string} [props.gradientTo] 内部柔光结束色
 * @returns {import('react').JSX.Element}
 */
export function MagicCard(props) {
  const {
    children,
    className,
    gradientSize = 200,
    gradientColor = "var(--ds-surface-hover)",
    gradientOpacity = 0.8,
    gradientFrom = "var(--ds-accent-teal)",
    gradientTo = "var(--ds-accent-gold)",
  } = props

  const mouseX = useMotionValue(-gradientSize)
  const mouseY = useMotionValue(-gradientSize)

  const pointer = useRef(null)
  const position = useCallback(() => {
    const point = pointer.current
    pointer.current = null
    if (!point || !point.node.isConnected || document.hidden) return
    const box = point.node.getBoundingClientRect()
    mouseX.set(point.x - box.left)
    mouseY.set(point.y - box.top)
  }, [mouseX, mouseY])

  const reset = useCallback(() => {
    pointer.current = null
    cancelFrame(position)
  }, [position])

  const handlePointerMove = useCallback((e) => {
    pointer.current = { node: e.currentTarget, x: e.clientX, y: e.clientY }
    frame.read(position)
  }, [position])

  useEffect(() => {
    const handleGlobalPointerOut = (e) => {
      if (!e.relatedTarget) reset()
    }
    window.addEventListener("pointerout", handleGlobalPointerOut)
    window.addEventListener("blur", reset)
    document.addEventListener("visibilitychange", reset)
    return () => {
      reset()
      window.removeEventListener("pointerout", handleGlobalPointerOut)
      window.removeEventListener("blur", reset)
      document.removeEventListener("visibilitychange", reset)
    }
  }, [reset])

  const spotlightBackground = useMotionTemplate`
    radial-gradient(${gradientSize}px circle at ${mouseX}px ${mouseY}px,
      ${gradientColor},
      transparent 100%
    )
  `

  const tintBackground = useMotionTemplate`
    radial-gradient(${gradientSize}px circle at ${mouseX}px ${mouseY}px,
      ${gradientFrom},
      ${gradientTo},
      transparent 100%
    )
  `

  return (
    <motion.div
      className={cn(
        "group/magic-card relative isolate overflow-hidden rounded-[inherit] border",
        className
      )}
      onPointerMove={handlePointerMove}
      onPointerEnter={handlePointerMove}
      onPointerLeave={reset}
      style={{
        borderColor: "var(--ds-border-default)",
        backgroundColor: "var(--ds-surface-card)",
      }}
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-30 overflow-hidden rounded-[inherit]"
      >
        <div className="absolute inset-0 opacity-0 transition-opacity duration-300 group-hover/magic-card:opacity-100 motion-reduce:transition-none">
          <motion.div
            suppressHydrationWarning
            className="absolute inset-0"
            style={{ background: spotlightBackground, opacity: gradientOpacity }}
          />
          <motion.div
            suppressHydrationWarning
            className="absolute inset-0"
            style={{
              background: tintBackground,
              // 聚光关闭时内圈柔光不留任何残留
              opacity: gradientOpacity > 0 ? INNER_TINT_OPACITY : 0,
            }}
          />
        </div>
      </div>
      <div className="relative z-40">{children}</div>
    </motion.div>
  )
}
