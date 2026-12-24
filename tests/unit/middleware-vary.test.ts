/**
 * G5-1/G5-2: edge cache helper hygiene + Vary fan-out.
 */
import { describe, it, expect } from 'vitest';
import { mergeVary } from '@/lib/request-bootstrap';

describe('mergeVary helper (G5-1)', () => {
  it('returns additions when there is no existing header', () => {
    expect(mergeVary(null, ['Cookie', 'Accept-Encoding'])).toBe('Cookie, Accept-Encoding');
  });

  it('preserves existing tokens', () => {
    expect(mergeVary('Accept', ['Cookie'])).toBe('Accept, Cookie');
  });

  it('dedupes repeated tokens', () => {
    expect(mergeVary('Cookie, Accept', ['Cookie'])).toBe('Cookie, Accept');
  });

  it('normalises whitespace in existing values', () => {
    expect(mergeVary(' Cookie ,  Accept ', ['Accept-Encoding'])).toBe('Cookie, Accept, Accept-Encoding');
  });
});
