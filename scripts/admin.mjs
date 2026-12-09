#!/usr/bin/env node
// The operator's command line: calls to `/admin/*`, with no logic of its own.
//
//   scripts/admin.mjs enrol "Alex Rivera"
//   scripts/admin.mjs list
//   scripts/admin.mjs delete 0a51cfc6-11db-4c07-8945-a776b069888f
//   scripts/admin.mjs signout 0a51cfc6-11db-4c07-8945-a776b069888f
//   scripts/admin.mjs voucher 0a51cfc6-11db-4c07-8945-a776b069888f
//   scripts/admin.mjs voucher-revoke 0a51cfc6-11db-4c07-8945-a776b069888f
//   scripts/admin.mjs reset-codes someone@example.com
//   scripts/admin.mjs audit [tenantId] [limit]
//   scripts/admin.mjs growth
//   scripts/admin.mjs dump <tenantId> [afterMs]
//   scripts/admin.mjs dumps <tenantId>
//   scripts/admin.mjs registry-copy
//   scripts/admin.mjs registry-copies
//   scripts/admin.mjs registry-restore <key> [tenantId]
//   scripts/admin.mjs bookmark <tenantId> [isoTime]
//   scripts/admin.mjs restore <tenantId> <bookmark>
//
// Credentials: see `admin-client.mjs`. Everything prints to stderr. An access
// code is printed once; the server keeps only its SHA-256.
import { adminFetch, adminSecret, adminSend, NO_SECRET } from './admin-client.mjs';

const USAGE =
  'usage: ADMIN_SECRET=… scripts/admin.mjs enrol <label> | list | ' +
  'delete <tenantId> | signout <tenantId> | voucher <tenantId> | voucher-revoke <tenantId> | reset-codes <address> | ' +
  'audit [tenantId] [limit] | growth | dump <tenantId> [afterMs] | dumps <tenantId> | ' +
  'registry-copy | registry-copies | registry-restore <key> [tenantId] | bookmark <tenantId> [isoTime] | restore <tenantId> <bookmark>';

const [subcommand, argument, second] = process.argv.slice(2);

function say(line) {
  process.stderr.write(`${line}\n`);
}

function refuse(message) {
  say(message);
  say(USAGE);
  process.exitCode = 2;
}

const admin = adminFetch;
const post = (path, payload) => adminSend('POST', path, payload);

async function enrol(label) {
  const enrolled = await post('/admin/enrol', { label });
  say(`rolerecord: enrolled ${enrolled.tenantId}`);
  say(`label: ${enrolled.label}`);
  say(enrolled.code);
  say(`rolerecord: ${enrolled.note}`);
}

async function list() {
  const { enrolled, counts } = await admin('/admin/list');
  if (enrolled.length === 0) {
    say('rolerecord: nobody is enrolled.');
    return;
  }
  for (const person of enrolled) {
    say(`${person.tenantId}  ${person.enrolledAt}  ${person.label}`);
  }
  say(`rolerecord: ${counts.enrolled} accounts, ${counts.withEmail} with an address, ${counts.hashOnly} still on a hash`);
}

async function remove(tenantId) {
  const report = await post('/admin/delete', { tenantId });
  say(`rolerecord: deleted ${report.tenantId}`);
  say(
    `object: removed ${report.object.removed.versions} stored versions` +
      (report.object.bookmark === null
        ? ' (no bookmark: this runtime has no point-in-time recovery)'
        : `, bookmark ${report.object.bookmark}`),
  );
  say(
    report.registry.removed === 1
      ? 'registry: removed the enrolment row'
      : 'registry: no row was registered under that id',
  );
  say(`oauth grants: revoked ${report.grants.revoked}`);
  if (report.grants.error !== undefined) {
    // The object and the row are already gone; some grants may still authorize.
    say(`oauth grants: ${report.grants.error}`);
    say('oauth grants: run delete again with the same id; the object is already clear.');
    process.exitCode = 1;
  }
  say(
    report.dumps === null
      ? 'r2 dumps: no bucket is bound to this deployment - there is nowhere to look'
      : `r2 dumps: removed ${report.dumps.removed}`,
  );
  if (report.dumps !== null && report.dumps.error !== undefined) {
    // A copy of their document may still be in the bucket.
    say(`r2 dumps: ${report.dumps.error}`);
    say('r2 dumps: run delete again with the same id; the object is already clear.');
    process.exitCode = 1;
  }
  if (report.registryCopies !== null) say(`registry copies: rewrote ${report.registryCopies.rewritten}`);
  if (report.registryCopies !== null && report.registryCopies.error !== undefined) {
    // Their row, address included, may still be in a registry copy.
    say(`registry copies: ${report.registryCopies.error}`);
    say('registry copies: run delete again with the same id; the object is already clear.');
    process.exitCode = 1;
  }
  if (report.subscription !== undefined) {
    // The row that named it is gone, so a rerun cannot cancel it.
    say(`subscription: not cancelled, ${report.subscription.error}`);
    say("subscription: cancel it in Stripe's dashboard.");
    process.exitCode = 1;
  }
}

async function signOut(tenantId) {
  const report = await post('/admin/signout', { tenantId });
  say(`rolerecord: revoked ${report.revoked} grants of ${report.tenantId}; the account stays`);
}

async function voucher(tenantId, give) {
  const report = await post(give ? '/admin/voucher' : '/admin/voucher-revoke', { tenantId });
  if (give) say(`rolerecord: ${report.tenantId} has a voucher: free hosting, no end date, no payment mails`);
  else if (report.until === null) say(`rolerecord: ${report.tenantId}'s voucher is revoked; this server takes no payments, so nothing ends`);
  else {
    const mailed = report.notice === 'sent' ? 'we mailed the notice' : 'no address held to mail: its home shows the date';
    say(`rolerecord: ${report.tenantId}'s voucher ends ${new Date(report.until).toISOString()}; then access ends unless paid (${mailed})`);
  }
}

async function resetCodes(address) {
  const report = await post('/admin/reset-codes', { address });
  say(report.reset ? 'rolerecord: that address can be sent codes again today.' : 'rolerecord: that address had no codes today; nothing to reset.');
}

async function registryCopy() {
  const report = await post('/admin/registry-copy', {});
  if (report.outcome === 'unconfigured') {
    say('rolerecord: no R2 bucket is bound to this deployment.');
    process.exitCode = 1;
    return;
  }
  say(`rolerecord: wrote ${report.key} (${report.bytes} bytes), expired ${report.expired}`);
  say(`rolerecord: next scheduled copy ${report.due ?? 'none'}`);
}

async function registryCopies() {
  const report = await admin('/admin/registry-copies');
  if (report.bucket === null) {
    say('rolerecord: no R2 bucket is bound to this deployment.');
    process.exitCode = 1;
    return;
  }
  if (report.copies.length === 0) {
    say('rolerecord: no registry copies stored.');
    return;
  }
  for (const one of report.copies) say(`${one.key}  ${one.size} bytes  ${one.uploaded}`);
}

// Destructive: the rows go back to that day's state, one account's or all. The key is never defaulted.
async function registryRestore(key, tenantId) {
  const report = await post('/admin/registry-restore', { key, ...(tenantId === undefined ? {} : { tenantId }) });
  say(`rolerecord: restored ${report.restored.tenants} accounts from ${report.key}`);
}

// With `afterMs`, moves the object's alarm instead, so the schedule takes the
// copy: the check in `docs/hosting/data.md` that scheduled work still runs after a deploy.
async function dump(tenantId, afterMs) {
  const after = afterMs === undefined || afterMs === '' ? undefined : Number(afterMs);
  if (after !== undefined && !Number.isSafeInteger(after)) {
    refuse('rolerecord: afterMs must be a whole number of milliseconds.');
    return;
  }
  const report = await post('/admin/dump', {
    tenantId,
    ...(after === undefined ? {} : { afterMs: after }),
  });
  if (report.scheduledAt !== undefined) {
    say(`rolerecord: ${tenantId} will dump at ${report.scheduledAt}`);
    return;
  }
  if (report.outcome === 'unconfigured') {
    say('rolerecord: no R2 bucket is bound to this deployment.');
    process.exitCode = 1;
    return;
  }
  if (report.outcome === 'empty') {
    say(`rolerecord: ${tenantId} has stored nothing - there was nothing to copy.`);
    return;
  }
  say(`rolerecord: wrote ${report.key} (${report.bytes} bytes, ${report.ms} ms)`);
  say(`rolerecord: next scheduled dump ${report.due ?? 'none'}`);
}

async function dumps(tenantId) {
  const report = await admin(`/admin/dumps?tenant=${encodeURIComponent(tenantId)}`);
  if (report.bucket === null) {
    say('rolerecord: no R2 bucket is bound to this deployment.');
    process.exitCode = 1;
    return;
  }
  if (report.dumps.length === 0) {
    say(`rolerecord: no copies stored for ${tenantId}.`);
    return;
  }
  for (const one of report.dumps) {
    say(`${one.key}  ${one.size} bytes  ${one.uploaded}`);
  }
}

// Reads and changes nothing. Print one before anything destructive.
async function bookmark(tenantId, at) {
  const query = at === undefined || at === '' ? '' : `?at=${encodeURIComponent(at)}`;
  const report = await admin(`/admin/tenants/${encodeURIComponent(tenantId)}/bookmark${query}`);
  say(`rolerecord: ${report.bookmark}`);
  say(`rolerecord: ${report.note}`);
}

// Destructive. The bookmark is never defaulted: "which moment" is the whole
// decision.
async function restore(tenantId, mark) {
  const report = await post(`/admin/tenants/${encodeURIComponent(tenantId)}/restore`, {
    bookmark: mark,
  });
  say(`rolerecord: restored ${report.tenantId} to ${report.bookmark}`);
  say(
    `now: version ${report.status.version}, ${report.status.rows.versions} stored versions, ` +
      `${report.status.auditEvents} audit events`,
  );
  // The only way back from a restore to the wrong moment; stored nowhere.
  say(`undo: ${report.undoBookmark}`);
  say('rolerecord: keep that undo bookmark until you are sure this was the right moment.');
}

async function audit(tenantId, limit) {
  const query = new URLSearchParams();
  if (tenantId !== undefined && tenantId !== '') query.set('tenant', tenantId);
  if (limit !== undefined && limit !== '') query.set('limit', limit);
  const suffix = query.size === 0 ? '' : `?${query.toString()}`;
  const { scope, events } = await admin(`/admin/audit${suffix}`);
  say(`rolerecord: ${events.length} event${events.length === 1 ? '' : 's'} for ${scope}`);
  for (const event of events) {
    const fields = Object.entries(event)
      .filter(([key]) => key !== 't' && key !== 'ev')
      .map(([key, value]) => `${key}=${typeof value === 'object' ? JSON.stringify(value) : value}`)
      .join(' ');
    say(`${event.t}  ${event.ev.padEnd(6)}  ${fields}`);
  }
}

async function main() {
  if (adminSecret() === '') {
    refuse(NO_SECRET);
    return;
  }
  switch (subcommand) {
    case 'enrol':
      if (argument === undefined || argument === '') {
        refuse('rolerecord: enrol needs a label.');
        return;
      }
      await enrol(argument);
      return;
    case 'list':
      await list();
      return;
    case 'delete':
      if (argument === undefined || argument === '') {
        refuse('rolerecord: delete needs a person id.');
        return;
      }
      await remove(argument);
      return;
    case 'signout':
      if (argument === undefined || argument === '') {
        refuse('rolerecord: signout needs a person id.');
        return;
      }
      await signOut(argument);
      return;
    case 'voucher':
    case 'voucher-revoke':
      if (argument === undefined || argument === '') {
        refuse(`rolerecord: ${subcommand} needs a person id.`);
        return;
      }
      await voucher(argument, subcommand === 'voucher');
      return;
    case 'reset-codes':
      if (argument === undefined || argument === '') {
        refuse('rolerecord: reset-codes needs an email address.');
        return;
      }
      await resetCodes(argument);
      return;
    case 'audit':
      await audit(argument, second);
      return;
    case 'growth':
      say(JSON.stringify(await admin('/admin/growth'), null, 2));
      return;
    case 'dump':
      if (argument === undefined || argument === '') {
        refuse('rolerecord: dump needs a person id.');
        return;
      }
      await dump(argument, second);
      return;
    case 'dumps':
      if (argument === undefined || argument === '') {
        refuse('rolerecord: dumps needs a person id.');
        return;
      }
      await dumps(argument);
      return;
    case 'registry-copy':
      await registryCopy();
      return;
    case 'registry-copies':
      await registryCopies();
      return;
    case 'registry-restore':
      if (argument === undefined || argument === '') {
        refuse('rolerecord: registry-restore needs a key. List them with `registry-copies`.');
        return;
      }
      await registryRestore(argument, second);
      return;
    case 'bookmark':
      if (argument === undefined || argument === '') {
        refuse('rolerecord: bookmark needs a person id.');
        return;
      }
      await bookmark(argument, second);
      return;
    case 'restore':
      if (argument === undefined || argument === '') {
        refuse('rolerecord: restore needs a person id.');
        return;
      }
      if (second === undefined || second === '') {
        refuse('rolerecord: restore needs a bookmark. Get one with `bookmark <tenantId> [isoTime]`.');
        return;
      }
      await restore(argument, second);
      return;
    default:
      refuse(
        subcommand === undefined
          ? 'rolerecord: no subcommand given.'
          : `rolerecord: unknown subcommand ${JSON.stringify(subcommand)}.`,
      );
  }
}

try {
  await main();
} catch (error) {
  say(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
