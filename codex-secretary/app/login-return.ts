export function loginReturn(raw: string | null, origin: string): string | undefined {
  if (!raw?.startsWith('/') || raw.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(raw)) return;
  const target = new URL(raw, origin);
  if (target.origin !== origin || !['/', '/antigravity'].includes(target.pathname)) return;
  target.searchParams.delete('returnTo');
  return target.pathname + target.search + target.hash;
}

export function antigravityLoginHref(location: Pick<Location, 'pathname' | 'search' | 'hash'>) {
  return '/?' + new URLSearchParams({ returnTo: location.pathname + location.search + location.hash });
}
