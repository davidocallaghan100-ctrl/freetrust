import { Suspense } from 'react'
import SearchPageClient from './SearchPageClient'

export default function SearchPage() {
  return (
    <Suspense fallback={<div className="ft-search-loading-page" aria-label="Loading search" />}>
      <SearchPageClient />
    </Suspense>
  )
}
