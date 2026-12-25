/** Enterprise no-op frame wrapper: upstream decorative whale artwork is disabled. */
import type { ReactNode } from 'react'
import type { HeroFrameOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'

/** Frame owner state and wrapped content. */
export type PixelWhaleProps = HeroFrameOwnerProps & { children: ReactNode }

/**
 * Pass through children without rendering any decorative whale canvas.
 * @param props - Frame owner state and wrapped children.
 * @returns The wrapped children unchanged.
 */
export function PixelWhale({ children }: PixelWhaleProps) {
  return <>{children}</>
}
