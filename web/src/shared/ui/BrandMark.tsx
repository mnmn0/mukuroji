import iconUrl from '../../assets/mukuroji-icon.svg'

/** Props accepted by {@link BrandMark}. */
type BrandMarkProps = {
  /** Renders the 28px sidebar size instead of the 40px page size. */
  small?: boolean
}

/**
 * Renders the mukuroji icon: the two seeds on the logo's dark ground.
 *
 * @param props - Size of the mark.
 * @returns The decorative brand icon.
 */
export function BrandMark({ small = false }: BrandMarkProps) {
  const markSize = small ? 'h-7 w-7 rounded-[7px]' : 'h-10 w-10 rounded-[10px]'

  return (
    <img
      className={`${markSize} flex-none object-contain`}
      src={iconUrl}
      alt=""
      aria-hidden="true"
    />
  )
}
