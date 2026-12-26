import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ShoppingCart } from 'lucide-react';
import { usePhotoSales } from './PhotoSalesContext';
import { effectivePhotoPrice, formatPhotoPrice } from './photoSales';
import { twMerge } from 'tailwind-merge';

interface PurchaseBadgePhoto {
  id: number;
  filename?: string;
  original_filename?: string | null;
  uploaded_at?: string | null;
  photo_price?: number | null;
  thumbnail_url?: string | null;
  sale_token?: string | null;
  is_purchased?: boolean;
  type?: string;
  media_type?: string;
}

/**
 * Photo sales — always-visible price chip on gallery tiles.
 *
 * One tap adds the photo to the cart at its price (gallery price or
 * per-photo override); a photo already in the cart reads "In cart" and opens
 * the cart instead. A dark translucent pill, so it reads on light and dark
 * photos alike. Photos that are not for sale (no sale_token) get no chip.
 */
/**
 * `compact`: for a tile row too narrow for the chip (Gallery Folio). It has
 * no skin of its own: the row it sits in passes one in `className`, so every
 * control of that row looks alike. A check alone once in the cart.
 *
 * Before that it shows the price, because one tap adds the photo and a touch
 * screen has no tooltip to read the price in first. The row is the container
 * the badge asks about its width: from 12rem it holds a pill with the price;
 * below that only a 32 px cart icon fits beside the row's other controls, and
 * the first tap shows the price over the row (right-aligned, at most the
 * row's width), the second adds the photo. A tap elsewhere or Escape puts the
 * price away again. The row must be `relative` for that overlay.
 */
export const PhotoPurchaseBadge: React.FC<{ photo: PurchaseBadgePhoto; className?: string; compact?: boolean }> = ({ photo, className, compact = false }) => {
  const { t } = useTranslation();
  const photoSales = usePhotoSales();
  const [revealed, setRevealed] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const priceRef = useRef<HTMLSpanElement>(null);
  const revealRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!revealed) return undefined;
    const away = (event: Event) => {
      const target = event.target as Node | null;
      if (target && (buttonRef.current?.contains(target) || revealRef.current?.contains(target))) return;
      setRevealed(false);
    };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setRevealed(false); };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('keydown', escape);
    };
  }, [revealed]);

  if (!photoSales.checkoutReady) return null;
  if (photo.type === 'video' || photo.media_type === 'video') return null;

  if (photo.is_purchased) {
    const purchasedLabel = t('photoSales.purchased', 'Purchased');
    if (compact) {
      return (
        <span
          role="img"
          className={twMerge('absolute bottom-2 left-2 z-10 inline-flex h-8 w-8 items-center justify-center rounded-full pointer-events-auto [@container_(max-width:8rem)]:h-7 [@container_(max-width:8rem)]:w-7', className)}
          title={purchasedLabel}
          aria-label={purchasedLabel}
          data-photo-purchased="true"
        >
          <Check className="w-4 h-4" aria-hidden="true" />
        </span>
      );
    }
    return (
      <span
        className={twMerge('photo-sales-chip absolute bottom-2 left-2 z-10 inline-flex items-center gap-1.5 rounded-full py-1 pl-2 pr-2.5 text-xs font-semibold pointer-events-auto', className)}
        title={purchasedLabel}
        data-photo-purchased="true"
      >
        <Check className="w-3.5 h-3.5" aria-hidden="true" />
        {purchasedLabel}
      </span>
    );
  }

  const price = effectivePhotoPrice(photoSales.price, photo.photo_price);
  const priceLabel = formatPhotoPrice(price, photoSales.currency || 'EUR');
  if (!photo.sale_token) return null;
  const inCart = photoSales.cartItemIds.has(photo.id);

  const add = () => { setRevealed(false); photoSales.addToCart(photo); };
  // The price in the pill is hidden by the container query in a narrow row:
  // then the first tap shows it instead of adding.
  const priceHidden = () => !priceRef.current || window.getComputedStyle(priceRef.current).display === 'none';

  if (compact) {
    return (
      <>
        <button
          ref={buttonRef}
          type="button"
          className={twMerge(`absolute bottom-2 left-2 z-10 inline-flex h-8 items-center justify-center rounded-full pointer-events-auto [@container_(max-width:8rem)]:h-7 ${inCart
            ? 'w-8 [@container_(max-width:8rem)]:w-7'
            : 'w-8 [@container_(max-width:8rem)]:w-7 [@container_(min-width:12rem)]:w-auto [@container_(min-width:12rem)]:min-w-8 [@container_(min-width:12rem)]:px-2.5 text-xs font-semibold tabular-nums whitespace-nowrap'}`, className)}
          aria-label={inCart
            ? t('photoSales.inCartOpen', 'In your cart — open the cart')
            : t('photoSales.addToCartPrice', 'Add photo to cart for {{price}}', { price: priceLabel })}
          aria-expanded={inCart ? undefined : revealed}
          title={inCart ? t('photoSales.inCart', 'In cart') : priceLabel}
          data-photo-purchase
          data-in-cart={inCart ? 'true' : undefined}
          onClick={(event) => {
            event.stopPropagation();
            if (inCart) photoSales.openCart();
            else if (!revealed && priceHidden()) setRevealed(true);
            else add();
          }}
        >
          {inCart
            ? <Check className="w-4 h-4" aria-hidden="true" />
            : <>
              <ShoppingCart className="w-4 h-4 [@container_(min-width:12rem)]:hidden" aria-hidden="true" />
              <span ref={priceRef} data-lane-price className="hidden [@container_(min-width:12rem)]:inline">{priceLabel}</span>
            </>}
        </button>
        {revealed && !inCart && (
          // Over the row, not in it: the row has no room for it. A second way
          // to the same action for a finger; the button above is the one a
          // keyboard and a screen reader use, its name carries the price.
          <span
            ref={revealRef}
            data-lane-price-reveal
            aria-hidden="true"
            className="absolute right-0 inset-y-0 z-20 inline-flex max-w-[100cqw] items-center gap-1.5 overflow-hidden rounded-full bg-white px-3 text-xs font-semibold tabular-nums whitespace-nowrap text-neutral-900 shadow-md pointer-events-auto cursor-pointer"
            onClick={(event) => { event.stopPropagation(); add(); }}
          >
            <ShoppingCart className="w-4 h-4 shrink-0" aria-hidden="true" />
            {priceLabel}
          </span>
        )}
      </>
    );
  }

  return (
    <button
      type="button"
      className={twMerge('photo-sales-chip absolute bottom-2 left-2 z-10 inline-flex items-center gap-1.5 rounded-full py-1 pl-2 pr-2.5 text-xs font-semibold pointer-events-auto', className)}
      aria-label={inCart
        ? t('photoSales.inCartOpen', 'In your cart — open the cart')
        : t('photoSales.addToCartPrice', 'Add photo to cart for {{price}}', { price: priceLabel })}
      title={inCart ? undefined : t('photoSales.buyTitle', 'Buy this photo in full quality, without watermark')}
      data-photo-purchase
      data-in-cart={inCart ? 'true' : undefined}
      onClick={(event) => { event.stopPropagation(); if (inCart) photoSales.openCart(); else photoSales.addToCart(photo); }}
    >
      {inCart ? <Check className="w-3.5 h-3.5" aria-hidden="true" /> : <ShoppingCart className="w-3.5 h-3.5" aria-hidden="true" />}
      {inCart ? t('photoSales.inCart', 'In cart') : priceLabel}
    </button>
  );
};
