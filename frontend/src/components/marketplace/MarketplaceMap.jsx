import React, { useEffect, useRef } from 'react';
import LazyMapView from '../LazyMapView';

/**
 * MarketplaceMap
 *
 * Lazy-loaded map view for the marketplace. Renders product markers and
 * notifies the parent when a marker is selected. Kept as a thin wrapper so
 * `Marketplace.jsx` can lazy-load the heavy map bundle via `LazyMapView`.
 */
export default function MarketplaceMap({
  products = [],
  selectedProductId = null,
  onSelectProduct,
  center = null,
  zoom = 12,
  className = '',
}) {
  const mapRef = useRef(null);

  useEffect(() => {
    if (!mapRef.current || !center) return;
    if (typeof mapRef.current.setCenter === 'function') {
      mapRef.current.setCenter(center);
    }
  }, [center]);

  const markers = products
    .filter((p) => p && p.location && typeof p.location.lat === 'number' && typeof p.location.lng === 'number')
    .map((p) => ({
      id: p.id,
      lat: p.location.lat,
      lng: p.location.lng,
      title: p.name || p.title || 'Product',
      selected: p.id === selectedProductId,
    }));

  return (
    <div className={`marketplace-map ${className}`.trim()} role="region" aria-label="Marketplace map">
      <LazyMapView
        ref={mapRef}
        markers={markers}
        center={center}
        zoom={zoom}
        onMarkerClick={(marker) => {
          if (onSelectProduct && marker) onSelectProduct(marker.id);
        }}
      />
    </div>
  );
}
