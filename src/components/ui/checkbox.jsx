import * as React from "react"
import { cn } from "cn"
import { CheckIcon } from "lucide-react"
import { Checkbox as CheckboxPrimitive } from "radix-ui"

const checkboxClass = "peer relative size-4 shrink-0 rounded-[4px] border border-input shadow-xs transition-shadow outline-none after:absolute after:-inset-2.5 after:content-[''] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=checked]:text-primary-foreground dark:bg-input/30 dark:aria-invalid:ring-destructive/40 dark:data-[state=checked]:bg-primary"
const indicatorClass = "grid place-content-center text-current transition-none"

function Checkbox({
  tableRow,
  className,
  ...props
}) {
  const classes = className ? cn(checkboxClass, className) : checkboxClass
  // Non-form mailbox rows only need a controlled boolean. A native button
  // handles focus, labels and Space without mounting a form observer and
  // re-rendering every checkbox to register its ref. Tri-state stays on Radix.
  if (tableRow && typeof props.checked === "boolean") {
    const { checked, onCheckedChange, onKeyDown, onClick, ...button } = props
    const state = checked ? "checked" : "unchecked"
    return (
      <button
        {...button}
        type="button"
        role="checkbox"
        aria-checked={checked}
        data-slot="checkbox"
        data-state={state}
        data-disabled={props.disabled ? "" : undefined}
        className={classes}
        onKeyDown={event => {
          onKeyDown?.(event)
          if (event.key === "Enter") event.preventDefault()
        }}
        onClick={event => {
          onClick?.(event)
          if (!event.defaultPrevented) onCheckedChange?.(!checked)
        }}
      >
        {checked && (
          <span data-slot="checkbox-indicator" data-state={state} className={indicatorClass}>
            <CheckIcon className="size-3.5" />
          </span>
        )}
      </button>
    )
  }
  return (
    <CheckboxPrimitive.Root
      data-slot="checkbox"
      className={classes}
      {...props}
    >
      <CheckboxPrimitive.Indicator
        data-slot="checkbox-indicator"
        className={indicatorClass}
      >
        <CheckIcon className="size-3.5" />
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  )
}

export { Checkbox }
