import { cva, type VariantProps } from 'class-variance-authority'
import type { ComponentProps } from 'react'
import { cn } from '../../lib/cn'

const styles = cva(
  'inline-flex shrink-0 items-center justify-center gap-2 font-medium select-none transition-[background-color,opacity,scale] duration-150 active:scale-[0.98] motion-reduce:active:scale-100 disabled:pointer-events-none disabled:not-has-[.moon]:opacity-40',
  {
    variants: {
      variant: {
        primary: '[&_.moon]:[--moon-shadow:#cfcec8] bg-light text-room active:bg-light/85',
        secondary: 'bg-lifted text-light active:bg-lifted/70',
        quiet: 'text-muted active:text-light',
        danger: 'bg-lifted text-danger active:bg-lifted/70',
      },
      size: {
        wide: 'min-h-13 w-full rounded-2xl px-5 py-3 text-[1.0625rem]',
        pill: 'min-h-[max(3rem,44px)] rounded-full px-6 text-[1.0625rem]',
        small: 'min-h-tap rounded-full px-4 text-[0.9375rem]',
        icon: 'size-tap rounded-full',
      },
    },
    defaultVariants: { variant: 'primary', size: 'wide' },
  },
)

type ButtonProps = ComponentProps<'button'> & VariantProps<typeof styles>

export function Button({ className, variant, size, type = 'button', ...props }: ButtonProps) {
  return <button type={type} className={cn(styles({ variant, size }), className)} {...props} />
}
