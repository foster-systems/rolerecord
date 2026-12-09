// The `/admin/*` client shared by `admin.mjs` and `migrate.mjs`.
//
// The secret comes from `GRAPHLOG_ADMIN_SECRET` (the operator's seat), then
// `ADMIN_SECRET` (its name on the Worker), never from an argument: arguments
// land in the process table and shell history.
//
//   read -rs ADMIN_SECRET && export ADMIN_SECRET
//
// `ROLERECORD_ORIGIN`, else the seat's `GRAPHLOG_ORIGIN`, overrides the origin.

export const ORIGIN = process.env.ROLERECORD_ORIGIN ?? process.env.GRAPHLOG_ORIGIN ?? 'https://app.rolerecord.com';

export function adminSecret() {
  const first = process.env.GRAPHLOG_ADMIN_SECRET;
  if (first !== undefined && first !== '') return first;
  const second = process.env.ADMIN_SECRET;
  if (second !== undefined && second !== '') return second;
  return '';
}

export const NO_SECRET =
  'rolerecord: neither ADMIN_SECRET nor GRAPHLOG_ADMIN_SECRET is set in the environment.';

// Throws on anything but a 2xx JSON body: a step that half-worked must stop
// the procedure.
export async function adminFetch(path, init = {}) {
  const response = await fetch(`${ORIGIN}${path}`, {
    ...init,
    headers: { ...(init.headers ?? {}), 'x-graphlog-admin': adminSecret() },
  });
  const text = await response.text();
  if (response.status === 401) {
    throw new Error(
      'rolerecord: the admin secret was not accepted. Check ADMIN_SECRET (or ' +
        'GRAPHLOG_ADMIN_SECRET), and that ADMIN_SECRET is set on the Worker (`wrangler secret list`).',
    );
  }
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`rolerecord: ${path} answered ${response.status} with ${text.slice(0, 200)}`);
  }
  if (!response.ok) {
    const detail = body.detail === undefined ? '' : `\n  ${body.detail}`;
    throw new Error(`rolerecord: ${path} answered ${response.status}: ${body.error ?? text}${detail}`);
  }
  return body;
}

export function adminSend(method, path, payload) {
  return adminFetch(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
}
