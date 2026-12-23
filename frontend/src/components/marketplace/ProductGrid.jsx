import React from 'react';
import InfiniteList from '../InfiniteList';
import ProductCard from '../ProductCard';

/**
 * ProductGrid renders marketplace products using InfiniteList so that
 * pagination/loading behaviour is shared across the app.
 *
 * Props:
 * - products: array of product objects
 * - loading: boolean
 * - hasMore: boolean
 * - onLoadMore: () => void
 * - onClearFilters: () => void
 * - emptyMessage: optional string
 */
export default function ProductGrid({
  products = [],
  loading = false,
  hasMore = false,
  onLoadMore,
  onClearFilters,
  emptyMessage = 'No products match your filters.',
}) {
  if (!loading && products.length === 0) {
    return (
      <div className="marketplace-empty" role="status" aria-live="polite">
        <p>{emptyMessage}</p>
        {onClearFilters && (
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onClearFilters}
          >
            Clear filters
          </button>
        )}
      </div>
    );
  }

  return (
    <InfiniteList
      items={products}
      loading={loading}
      hasMore={hasMore}
      onLoadMore={onLoadMore}
      renderItem={(product) => (
        <ProductCard key={product.id} product={product} />
      )}
      className="marketplace-product-grid"
    />
  );
}
