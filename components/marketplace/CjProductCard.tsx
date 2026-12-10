import Link from 'next/link'
import type { CjPublicProduct } from '@/lib/fulfillment/cj-catalogue'
import styles from './CjProductsCatalog.module.css'

export default function CjProductCard({ product }: { product: CjPublicProduct }) {
  return (
    <article className={styles.card}>
      <Link href={`/products/cj/${product.id}`} className={styles.imageLink} aria-label={`View ${product.title}`}>
        <div className={styles.imageFrame}>
          {product.imageUrl
            ? <img src={product.imageUrl} alt={product.title} loading="lazy" className={styles.productImage} />
            : <span aria-hidden="true" className={styles.imageFallback}>▱</span>}
          <span className={styles.sellerBadge}>Sold by FreeTrust</span>
        </div>
      </Link>
      <div className={styles.cardBody}>
        {product.category ? <span className={styles.cardCategory}>{product.category}</span> : null}
        <Link href={`/products/cj/${product.id}`} className={styles.cardTitle}>{product.title}</Link>
        {product.variantLabel ? <span className={styles.variantLabel}>{product.variantLabel}</span> : null}
        <div className={styles.cardFooter}>
          <strong className={styles.price}>{new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR' }).format(product.priceEurCents / 100)}</strong>
          <Link href={`/products/cj/${product.id}`} className={styles.viewLink}>View</Link>
        </div>
        <span className={styles.deliveryInfo}>
          Ships to Ireland{product.shippingEstimate ? ` · ${product.shippingEstimate}` : ''}
        </span>
      </div>
    </article>
  )
}
