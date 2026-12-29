import type { Target } from '../core/config.js';
import { requireThat } from '../core/errors.js';
import { endpoint, type Generation } from './adapter.js';

/** Only identifiers can vary in an operation path. No path or query is accepted from tools. */
export function submissionEndpoint(target: Target, input: Generation) {
  let path = target.op.path;
  if (path.includes('{voice}')) {
    const voice = input.voice ?? target.profile.audio?.voice;
    requireThat(
      voice && /^[a-zA-Z0-9_-]{1,128}$/.test(voice),
      'Supply an alphanumeric voice ID, optionally with dashes and underscores.',
      'voice',
    );
    path = path.replace('{voice}', voice);
  }
  return endpoint(target.profile, path.replace('{model}', target.model));
}

// BFL assigns a region on submission. Never allow arbitrary response URLs to receive credentials.
function bflOrigin(url: URL) {
  return url.protocol === 'https:' && !url.port && /^api(?:\.[a-z0-9-]+)?\.bfl\.ai$/.test(url.hostname);
}
export function pollEndpoint(t: Target, id: string, returned?: unknown) {
  const poll = t.op.poll;
  requireThat(poll, 'Polling is not configured.');
  const local = endpoint(t.profile, poll.path, id);
  if (poll.routing === 'fixed') return local;
  const expected = new URL(local);
  const error = 'Invalid polling URL. Check the provider task history.';
  requireThat(typeof returned === 'string' && returned.length <= 2048 && URL.canParse(returned), error);
  const remote = new URL(returned);
  requireThat(
    !remote.username &&
      !remote.password &&
      !remote.hash &&
      (remote.origin === expected.origin || (bflOrigin(expected) && bflOrigin(remote))) &&
      remote.pathname === expected.pathname &&
      remote.search === expected.search,
    error,
  );
  return remote.origin + expected.pathname + expected.search;
}
