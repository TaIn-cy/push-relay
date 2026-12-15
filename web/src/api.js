export function apiPath(q) {
  return '/admin/api/' + q;
}

export async function apiFetch(q, options = {}) {
  const r = await fetch(apiPath(q), options);
  if (r.status === 401) {
    location.href = '/login';
    throw new Error('unauthorized');
  }
  return r;
}

export async function postJson(q, body) {
  return apiFetch(q, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}
