// The mark is a horned moon that holds a dark disc with a pinhole of light in
// it: the moon of old myths, and the eclipse a camera obscura was built to
// watch. Shared by the app and the icon generator.
export const MARK = {
  center: 50,
  radius: 40,
  dark: '#1a1b1e',
  light: '#ecebe6',
  pinholeY: 34,
} as const

/** Horn tips sit this far above the middle, whatever the phase. */
const HORNS = 30
const FULL_WIDTH = 5
const PINHOLE = 3.6

/** The crescent between the moon's rim and its shadow. `light` runs from 0 to 1. */
export function moonPath(light: number): string {
  const { center, radius } = MARK
  if (light <= 0) return ''
  const shadow = radius - FULL_WIDTH * light
  // How far the shadow is raised so that both circles meet at the horn tips.
  const x = Math.sqrt(radius ** 2 - HORNS ** 2)
  const tip = center - HORNS
  const at = (value: number) => value.toFixed(3)
  const [left, right] = [`${at(center - x)} ${at(tip)}`, `${at(center + x)} ${at(tip)}`]
  return `M${left}A${radius} ${radius} 0 1 0 ${right}A${at(shadow)} ${at(shadow)} 0 1 1 ${left}Z`
}

/** Shut while the vault is locked. */
export const pinholeRadius = (light: number): string =>
  (PINHOLE * Math.max(0, (light - LOCKED) / (1 - LOCKED))).toFixed(3)

/** A sliver stays visible in the dark. */
export const LOCKED = 0.28
