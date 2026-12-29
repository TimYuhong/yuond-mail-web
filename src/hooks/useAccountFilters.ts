import { useSearchParams } from 'react-router-dom';

// Both lists use the same query keys and replace the current entry while typing.
export function useAccountFilters<T extends string>(choices: readonly T[]) {
  const [params, setParams] = useSearchParams();
  const filter = choices.find(value => value === params.get('filter')) ?? choices[0];
  const query = params.get('q') ?? '';

  function updateFilters(q: string, nextFilter: T) {
    const next = new URLSearchParams(params);
    if (q) next.set('q', q);
    else next.delete('q');
    if (nextFilter === 'all') next.delete('filter');
    else next.set('filter', nextFilter);
    setParams(next, { replace: true });
  }

  return { query, filter, updateFilters };
}
