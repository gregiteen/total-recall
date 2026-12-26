import AnimatedBrandMark from './AnimatedBrandMark'
import { BRAND } from '../../brand.config'

export type BrandVariant = 'lockup' | 'icon' | 'badge' | 'mark' | 'animated'

interface BrandMarkProps {
  variant?: BrandVariant
  /** Height in px (width auto). */
  height?: number
  className?: string
  alt?: string
  /** Dark obsidian glass plate behind mark/lockup. */
  plate?: boolean
  /** Render dynamic looping 3D vector animation mark. */
  animated?: boolean
  /** Surface polarity for selecting light vs dark vector assets. */
  surface?: 'dark' | 'light'
}

const SRC_DARK: Record<Exclude<BrandVariant, 'animated'>, string> = {
  lockup: BRAND.assets.lockupDark,
  icon: BRAND.assets.markDark,
  badge: BRAND.assets.markDark,
  mark: BRAND.assets.markDark,
}

const SRC_LIGHT: Record<Exclude<BrandVariant, 'animated'>, string> = {
  lockup: BRAND.assets.lockupLight,
  icon: BRAND.assets.markLight,
  badge: BRAND.assets.markLight,
  mark: BRAND.assets.markLight,
}

export { AnimatedBrandMark, BRAND }

export default function BrandMark({
  variant = 'lockup',
  height = 40,
  className = '',
  alt = BRAND.displayName,
  plate = false,
  animated = false,
  surface = 'dark',
}: BrandMarkProps) {
  if (animated || variant === 'animated') {
    return <AnimatedBrandMark size={height} className={className} alt={alt} />
  }

  const isSquare = variant === 'icon' || variant === 'badge' || variant === 'mark'
  const srcMap = surface === 'light' ? SRC_LIGHT : SRC_DARK
  const img = (
    <img
      src={srcMap[variant]}
      alt={alt}
      height={height}
      width={isSquare ? height : undefined}
      className={className}
      style={{
        height,
        width: isSquare ? height : 'auto',
        maxWidth: '100%',
        objectFit: 'contain',
        display: 'block',
      }}
      draggable={false}
    />
  )

  if (!plate) return img

  return (
    <div
      className="brand-plate"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '8px 14px',
        borderRadius: 14,
        background: surface === 'light' ? 'rgba(255, 255, 255, 0.82)' : 'rgba(11, 11, 14, 0.82)',
        backdropFilter: 'blur(24px)',
        boxShadow: surface === 'light'
          ? '0 0 0 1px rgba(226, 232, 240, 0.9), 0 8px 24px rgba(15, 23, 42, 0.08)'
          : '0 0 0 1px rgba(244, 244, 245, 0.12), 0 12px 32px rgba(0, 0, 0, 0.45)',
      }}
    >
      {img}
    </div>
  )
}

/** Compact p| hairline brand chip for nav / floating chrome. */
export function BrandChip({ size = 36, surface = 'dark' }: { size?: number; surface?: 'dark' | 'light' }) {
  return (
    <div
      className="brand-chip"
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.24),
        overflow: 'hidden',
        flexShrink: 0,
        boxShadow: surface === 'light'
          ? '0 0 0 1px #e2e8f0'
          : '0 0 0 1px #27272a',
        background: surface === 'light' ? BRAND.theme.surfaceLight : BRAND.theme.surfaceDark,
      }}
    >
      <img
        src={surface === 'light' ? BRAND.assets.markLight : BRAND.assets.markDark}
        alt=""
        width={size}
        height={size}
        style={{ width: '100%', height: '100%', objectFit: 'cover' }}
        draggable={false}
      />
    </div>
  )
}
