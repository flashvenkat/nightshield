/** Maximum accepted cgroup.events text length, in ASCII characters. */
export const MAX_CGROUP_EVENTS_LENGTH = 4096;

export type CgroupEventsResult =
  | { state: 'valid'; populated: boolean; frozen?: boolean }
  | { state: 'invalid' };

/**
 * Parse a bounded snapshot of cgroup v2 events. This only describes the supplied
 * text; it does not establish cgroup ownership, quiescence, or readiness.
 * Unknown fields must have an ASCII identifier and an unsigned decimal value.
 */
export function parseCgroupEvents(text: string): CgroupEventsResult {
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_CGROUP_EVENTS_LENGTH) {
    return { state: 'invalid' };
  }

  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const seen = new Set<string>();
  let populated: boolean | undefined;
  let frozen: boolean | undefined;
  for (const line of lines) {
    const match = /^([a-z][a-z0-9_]*)[ \t]+([0-9]+)$/.exec(line);
    if (!match || seen.has(match[1])) return { state: 'invalid' };
    const [, name, value] = match;
    seen.add(name);
    if (name === 'populated' || name === 'frozen') {
      if (value !== '0' && value !== '1') return { state: 'invalid' };
      if (name === 'populated') populated = value === '1';
      else frozen = value === '1';
    }
  }
  if (populated === undefined) return { state: 'invalid' };
  return frozen === undefined ? { state: 'valid', populated } : { state: 'valid', populated, frozen };
}
