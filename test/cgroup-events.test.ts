import { describe, expect, it } from 'vitest';
import { MAX_CGROUP_EVENTS_LENGTH, parseCgroupEvents } from '../src/cgroup-events.js';

describe('cgroup.events parser', () => {
  it('parses both flags in either order and permits a final newline', () => {
    expect(parseCgroupEvents('populated 1\nfrozen 0\n')).toEqual({ state: 'valid', populated: true, frozen: false });
    expect(parseCgroupEvents('frozen\t1\npopulated 0')).toEqual({ state: 'valid', populated: false, frozen: true });
    expect(parseCgroupEvents('populated 0\n')).toEqual({ state: 'valid', populated: false });
  });

  it('accepts well-formed future numeric fields without interpreting them', () => {
    expect(parseCgroupEvents('future_event 12345678901234567890\npopulated 1\n')).toEqual({ state: 'valid', populated: true });
  });

  it.each([
    '', 'frozen 0\n', 'populated 0\npopulated 1\n',
    'populated 0\nfrozen 0\nfrozen 1\n', 'populated 0\nfuture 1\nfuture 2\n',
    'populated 2\n', 'populated 01\n', 'populated -1\n', 'populated 0\nfrozen 2\n',
    'populated 0\nfuture nope\n', 'populated 0\nfuture -1\n', 'populated 0\nfuture 1 extra\n',
    'populated 0\nBad 1\n', 'populated 0\nfuture-key 1\n', 'populated 0\n\n',
    ' populated 0\n', 'populated 0 \n', 'populated 0\r\n', 'populated 0\u0000',
  ])('rejects malformed or ambiguous input %j', input => {
    expect(parseCgroupEvents(input)).toEqual({ state: 'invalid' });
  });

  it('bounds the complete input before parsing', () => {
    const prefix = 'populated 0\nfuture ';
    const atLimit = prefix + '1'.repeat(MAX_CGROUP_EVENTS_LENGTH - prefix.length);
    expect(parseCgroupEvents(atLimit)).toEqual({ state: 'valid', populated: false });
    expect(parseCgroupEvents(atLimit + '1')).toEqual({ state: 'invalid' });
  });
});
