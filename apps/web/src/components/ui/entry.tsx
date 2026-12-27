import { ChevronRight } from 'lucide-react'

interface EntryProps {
  title: string
  text: string
  disabled?: boolean
  onClick: () => void
}

/** A row that leads somewhere, with a line on what is there. */
export function Entry({ title, text, disabled, onClick }: EntryProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="-mx-2 flex items-center justify-between gap-4 rounded-xl px-2 py-2 text-left active:bg-light/5"
    >
      <span>
        <span className="block text-[0.9375rem] font-medium">{title}</span>
        <span className="block text-[0.9375rem] leading-snug text-muted">{text}</span>
      </span>
      {!disabled && (
        <ChevronRight
          className="size-5 shrink-0 text-faint"
          strokeWidth={1.75}
          aria-hidden="true"
        />
      )}
    </button>
  )
}
