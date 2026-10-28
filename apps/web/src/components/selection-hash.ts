/** Top-level hash route segment, e.g. `#/tools/research?x=1` → `tools`. */
export function topRoute(hash: string): string {
  return hash.split('?')[0].split('/')[1] ?? '';
}

/**
 * The hash after selecting `id` under `key`, or null when the page that owns this
 * selection is no longer the current route: a list's late auto-select effect must
 * not write its key onto the page the user just navigated to.
 */
export function selectionHash(hash: string, key: string, id: string | null, ownerRoute: string): string | null {
  const [route, query = ''] = hash.split('?');
  if (topRoute(route) !== ownerRoute) return null;
  const params = new URLSearchParams(query);
  if (id === null) params.delete(key); else params.set(key, id);
  const nextQuery = params.toString();
  return `${route || '#/'}${nextQuery ? `?${nextQuery}` : ''}`;
}
