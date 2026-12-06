/** Absolute URL for an in-app path, respecting the deploy base path (e.g. GitHub Pages /real-poker/). */
export function appUrl(path: string): string {
  const base = import.meta.env.BASE_URL.replace(/\/$/, '');
  return `${location.origin}${base}${path.startsWith('/') ? path : '/' + path}`;
}
