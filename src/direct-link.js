export function normalizeRemotePath(value) {
  const parts = String(value || '/').replace(/\\/g, '/').split('/').filter(Boolean);
  return `/${parts.join('/')}`;
}

export function encodeRemotePath(value) {
  return normalizeRemotePath(value).split('/').map((part, index) => index === 0 ? '' : encodeURIComponent(part)).join('/');
}
