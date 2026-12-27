import { type ClassValue, clsx } from 'clsx'
import { extendTailwindMerge } from 'tailwind-merge'

/** Knows the sizes that styles.css adds, so that a later size replaces them. */
const twMerge = extendTailwindMerge({ extend: { theme: { spacing: ['edge', 'tap'] } } })

export const cn = (...inputs: ClassValue[]): string => twMerge(clsx(inputs))
