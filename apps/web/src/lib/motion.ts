/**
 * For everything that opens. Not a spring: browsers get those as a list of
 * points, and WebKit then moves every frame on the main thread, where a large
 * photo may just be arriving.
 */
export const opening = { duration: 0.34, ease: [0.22, 0.8, 0.24, 1] } as const
