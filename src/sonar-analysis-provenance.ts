import { z } from 'zod';

const MAX_RESPONSE_BYTES = 256_000;
const MAX_ANALYSES = 100;
const identifier = z.string().min(1).max(512).refine((value) => value.trim() === value && value.length > 0 && !/[\x00-\x1f\x7f]/.test(value));
const revision = z.string().regex(/^[0-9a-f]{40}$/);
const pageSchema = z.object({
  paging: z.object({ pageIndex: z.literal(1), pageSize: z.number().int().min(1).max(MAX_ANALYSES), total: z.number().int().min(1).max(MAX_ANALYSES) }),
  analyses: z.array(z.object({ key: identifier, date: z.string().max(35), revision })).min(1).max(MAX_ANALYSES),
});

/**
 * A trusted, read-only adapter. It must bind the real transport to the intended
 * endpoint, project and branch, reject redirects/misbinding, and limit response
 * bytes before parsing. This interface itself authenticates none of these.
 */
export interface LatestAnalysisReader {
  read(project: string, branch: string): Promise<unknown>;
}

/** Inputs must come from independent authorization, not from the response or callback. */
export interface AuthorizedAnalysisBaseline {
  project: string;
  branch: string;
  revision: string;
}

// Restrict accepted dates to complete, unambiguous ISO/Sonar timestamps. Check
// the calendar explicitly because Date.parse otherwise normalizes invalid dates.
function timestamp(value: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:?\d{2})$/.exec(value);
  if (!match) throw new Error();
  const [, y, mo, d, h, mi, s, fraction, zone] = match;
  const year = Number(y), month = Number(mo), day = Number(d), hour = Number(h), minute = Number(mi), second = Number(s);
  const local = new Date(0);
  local.setUTCFullYear(year, month - 1, day);
  local.setUTCHours(hour, minute, second, Number((fraction ?? '').padEnd(3, '0')));
  if (year < 1 || local.getUTCFullYear() !== year || local.getUTCMonth() !== month - 1 || local.getUTCDate() !== day || local.getUTCHours() !== hour || local.getUTCMinutes() !== minute || local.getUTCSeconds() !== second) throw new Error();
  let offset = 0;
  if (zone !== 'Z') {
    const digits = zone.slice(1).replace(':', '');
    const hours = Number(digits.slice(0, 2)), minutes = Number(digits.slice(2));
    if (hours > 14 || minutes > 59 || (hours === 14 && minutes !== 0)) throw new Error();
    offset = (hours * 60 + minutes) * (zone[0] === '+' ? 1 : -1);
  }
  return local.getTime() - offset * 60_000;
}

function latest(response: unknown) {
  // Clone to plain JSON and bound the entire response, including ignored fields.
  // The adapter must enforce its own byte limit before materializing the response.
  const json = JSON.stringify(response);
  if (typeof json !== 'string' || Buffer.byteLength(json, 'utf8') > MAX_RESPONSE_BYTES) throw new Error();
  const page = pageSchema.parse(JSON.parse(json));
  if (page.paging.total > page.paging.pageSize || page.analyses.length !== page.paging.total) throw new Error();
  const keys = new Set<string>();
  let previous = Infinity;
  for (const analysis of page.analyses) {
    const time = timestamp(analysis.date);
    if (keys.has(analysis.key) || time >= previous) throw new Error();
    keys.add(analysis.key);
    previous = time;
  }
  return page.analyses[0];
}

/**
 * Bracket a caller-supplied, read-only observation with identical latest-analysis
 * records. This is not a sandbox, permission to execute the callback, repair
 * authorization, or independent authentication of the source. The caller must
 * authorize the baseline and ensure the callback is read-only. A trusted API's
 * history/order and transport binding are assumed; ABA changes or rollback to
 * the same analysis between reads cannot be detected.
 */
export async function bracketSonarObservation<T>(reader: LatestAnalysisReader, baseline: AuthorizedAnalysisBaseline, observe: () => Promise<T>): Promise<T> {
  try {
    // Copy before awaiting: neither caller mutation nor callback can rebind reads.
    const project = identifier.parse(baseline.project);
    const branch = identifier.parse(baseline.branch);
    const expectedRevision = revision.parse(baseline.revision);
    const before = latest(await reader.read(project, branch));
    if (before.revision !== expectedRevision) throw new Error();
    const observation = await observe();
    const after = latest(await reader.read(project, branch));
    if (before.key !== after.key || before.revision !== after.revision || before.date !== after.date || after.revision !== expectedRevision) throw new Error();
    return observation;
  } catch {
    // Do not leak response fields, adapter exceptions, or observation errors.
    throw new Error('Sonar analysis provenance check failed');
  }
}
