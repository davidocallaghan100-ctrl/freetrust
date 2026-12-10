'use client'

import { useMemo, useState } from 'react'
import Link from 'next/link'
import type { CjPublicProduct } from '@/lib/fulfillment/cj-catalogue'
import CjProductCard from './CjProductCard'
import styles from './CjProductsCatalog.module.css'

export default function CjProductsCatalog({ products }: { products: CjPublicProduct[] }) {
  const [search, setSearch] = useState('')
  const [selectedCategory, setSelectedCategory] = useState('all')

  const categories = useMemo(() => Array.from(new Set(
    products.map((product) => product.category?.trim()).filter((category): category is string => Boolean(category)),
  )).sort((left, right) => left.localeCompare(right, 'en-IE')), [products])

  const filteredProducts = useMemo(() => {
    const term = search.trim().toLocaleLowerCase('en-IE')
    return products.filter((product) => {
      const matchesCategory = selectedCategory === 'all' || product.category === selectedCategory
      const searchable = [product.title, product.variantLabel, product.category].filter(Boolean).join(' ').toLocaleLowerCase('en-IE')
      return matchesCategory && (!term || searchable.includes(term))
    })
  }, [products, search, selectedCategory])

  return (
    <main className={styles.catalog}>
      <Link href="/products" className={styles.backLink}>← All products</Link>
      <header className={styles.header}>
        <p className={styles.eyebrow}>FREETRUST SUPPLIER CATALOGUE</p>
        <h1 className={styles.heading}>Products</h1>
        <p className={styles.subtitle}>Browse approved products with current verified stock and delivery to Ireland.</p>
      </header>

      {products.length > 0 ? (
        <>
          <label className={styles.searchBox}>
            <svg aria-hidden="true" viewBox="0 0 24 24" className={styles.searchIcon}>
              <circle cx="10.8" cy="10.8" r="6.8" fill="none" stroke="currentColor" strokeWidth="2" />
              <path d="m16 16 5 5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
            <span className={styles.srOnly}>Search supplier products</span>
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search products"
              className={styles.searchInput}
              autoComplete="off"
              spellCheck={false}
            />
            {search ? <button type="button" className={styles.clearSearch} onClick={() => setSearch('')} aria-label="Clear search">×</button> : null}
          </label>

          {categories.length > 0 ? (
            <nav className={styles.categoryRail} aria-label="Filter supplier products by category">
              <button type="button" className={`${styles.categoryChip} ${selectedCategory === 'all' ? styles.categoryChipActive : ''}`} aria-pressed={selectedCategory === 'all'} onClick={() => setSelectedCategory('all')}>All</button>
              {categories.map((category) => (
                <button
                  key={category}
                  type="button"
                  className={`${styles.categoryChip} ${selectedCategory === category ? styles.categoryChipActive : ''}`}
                  aria-pressed={selectedCategory === category}
                  onClick={() => setSelectedCategory(category)}
                >
                  {category}
                </button>
              ))}
            </nav>
          ) : null}

          <p className={styles.resultCount} role="status" aria-live="polite">
            {filteredProducts.length} {filteredProducts.length === 1 ? 'product' : 'products'} available
          </p>

          {filteredProducts.length > 0 ? (
            <div className={styles.productGrid}>
              {filteredProducts.map((product) => <CjProductCard key={product.id} product={product} />)}
            </div>
          ) : (
            <section className={styles.emptyState}>
              <h2>No matching products</h2>
              <p>Try another search or choose a different category.</p>
              <button type="button" onClick={() => { setSearch(''); setSelectedCategory('all') }}>Clear filters</button>
            </section>
          )}
        </>
      ) : (
        <section className={styles.emptyState}>
          <div aria-hidden="true" className={styles.emptyIcon}>▱</div>
          <h2>No supplier products available</h2>
          <p>Products appear here only after stock, Ireland shipping, pricing, tax, compliance, and returns checks are complete.</p>
        </section>
      )}
    </main>
  )
}
