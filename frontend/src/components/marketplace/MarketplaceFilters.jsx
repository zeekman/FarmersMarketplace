import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';

const SORTS = [
  { value: 'relevance', label: 'Relevance' },
  { value: 'price_asc', label: 'Price: low to high' },
  { value: 'price_desc', label: 'Price: high to low' },
  { value: 'newest', label: 'Newest' },
];

const ALLERGENS = ['gluten', 'dairy', 'nuts', 'soy', 'eggs'];

function useDebounced(value, delay = 300) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(id);
  }, [value, delay]);
  return debounced;
}

export default function MarketplaceFilters({ onClear }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const [sheetOpen, setSheetOpen] = useState(false);
  const [query, setQuery] = useState(searchParams.get('q') || '');
  const debouncedQuery = useDebounced(query);
  const firstRun = useRef(true);

  const filters = useMemo(() => ({
    category: searchParams.get('category') || '',
    min: searchParams.get('min') || '',
    max: searchParams.get('max') || '',
    organic: searchParams.get('organic') === 'true',
    distance: searchParams.get('distance') || '',
    sort: searchParams.get('sort') || 'relevance',
    allergens: (searchParams.get('allergens') || '').split(',').filter(Boolean),
  }), [searchParams]);

  const update = (key, value) => {
    const next = new URLSearchParams(searchParams);
    if (value === '' || value === null || value === undefined || value === false) {
      next.delete(key);
    } else {
      next.set(key, String(value));
    }
    setSearchParams(next);
  };

  useEffect(() => {
    if (firstRun.current) {
      firstRun.current = false;
      return;
    }
    const next = new URLSearchParams(searchParams);
    if (debouncedQuery) next.set('q', debouncedQuery);
    else next.delete('q');
    setSearchParams(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedQuery]);

  const toggleAllergen = (allergen) => {
    const current = filters.allergens;
    const next = current.includes(allergen)
      ? current.filter((a) => a !== allergen)
      : [...current, allergen];
    update('allergens', next.join(','));
  };

  const clearAll = () => {
    setQuery('');
    setSearchParams(new URLSearchParams());
    if (onClear) onClear();
  };

  const body = (
    <div className="marketplace-filters" role="search" aria-label="Marketplace filters">
      <label htmlFor="mp-search">Search</label>
      <input
        id="mp-search"
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search products"
      />
      <label htmlFor="mp-category">Category</label>
      <select id="mp-category" value={filters.category} onChange={(e) => update('category', e.target.value)}>
        <option value="">All</option>
        <option value="vegetables">Vegetables</option>
        <option value="fruits">Fruits</option>
        <option value="grains">Grains</option>
        <option value="dairy">Dairy</option>
      </select>
      <label htmlFor="mp-min">Min price</label>
      <input id="mp-min" type="number" min="0" value={filters.min} onChange={(e) => update('min', e.target.value)} />
      <label htmlFor="mp-max">Max price</label>
      <input id="mp-max" type="number" min="0" value={filters.max} onChange={(e) => update('max', e.target.value)} />
      <label htmlFor="mp-distance">Distance (km)</label>
      <input id="mp-distance" type="number" min="0" value={filters.distance} onChange={(e) => update('distance', e.target.value)} />
      <label htmlFor="mp-sort">Sort</label>
      <select id="mp-sort" value={filters.sort} onChange={(e) => update('sort', e.target.value)}>
        {SORTS.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
      </select>
      <label>
        <input type="checkbox" checked={filters.organic} onChange={(e) => update('organic', e.target.checked)} />
        Organic only
      </label>
      <fieldset>
        <legend>Exclude allergens</legend>
        {ALLERGENS.map((a) => (
          <label key={a}>
            <input type="checkbox" checked={filters.allergens.includes(a)} onChange={() => toggleAllergen(a)} />
            {a}
          </label>
        ))}
      </fieldset>
      <button type="button" onClick={clearAll}>Clear filters</button>
    </div>
  );

  return (
    <>
      <button
        type="button"
        className="marketplace-filters-toggle"
        aria-expanded={sheetOpen}
        aria-controls="marketplace-filters-sheet"
        onClick={() => setSheetOpen((o) => !o)}
      >
        Filters
      </button>
      <div className="marketplace-filters-desktop">{body}</div>
      {sheetOpen && (
        <div id="marketplace-filters-sheet" className="marketplace-filters-sheet" role="dialog" aria-modal="true" aria-label="Filters">
          {body}
          <button type="button" onClick={() => setSheetOpen(false)}>Close</button>
        </div>
      )}
    </>
  );
}
