"use client";
import { useRef } from "react"
import { AnimatePresence, motion, useInView } from "motion/react";
import usePrefersReducedMotion from "@/lib/usePrefersReducedMotion";

export function BlurFade({
  children,
  className,
  variant,
  duration = 0.14,
  delay = 0,
  offset = 0,
  direction = "down",
  inView = false,
  inViewMargin = "-50px",
  blur,
  ...props
}) {
  const reduce = usePrefersReducedMotion()
  const ref = useRef(null)
  const inactiveRef = useRef(null)
  const inViewResult = useInView(inView && !reduce ? ref : inactiveRef, { once: true, margin: inViewMargin })
  const isInView = !inView || inViewResult
  // Keep explicit effects for custom in-view reveals. Page entries only fade.
  const axis = direction === "left" || direction === "right" ? "x" : "y"
  const distance = direction === "right" || direction === "down" ? -offset : offset
  const combinedVariants = variant ?? {
    hidden: {
      opacity: 0,
      ...(inView && offset ? { [axis]: distance } : {}),
      ...(inView && blur ? { filter: `blur(${blur})` } : {}),
    },
    visible: {
      opacity: 1,
      ...(inView && offset ? { [axis]: 0 } : {}),
      ...(inView && blur ? { filter: "blur(0px)" } : {}),
    },
  }

  return (
    <AnimatePresence>
      <motion.div
        ref={ref}
        initial={reduce ? false : "hidden"}
        animate={reduce || isInView ? "visible" : "hidden"}
        exit={reduce ? undefined : "hidden"}
        variants={combinedVariants}
        transition={reduce ? { duration: 0 } : {
          delay,
          duration: inView || variant ? duration : Math.min(duration, 0.16),
          ease: "easeOut",
        }}
        className={className}
        {...props}
      >
        {children}
      </motion.div>
    </AnimatePresence>
  )
}
