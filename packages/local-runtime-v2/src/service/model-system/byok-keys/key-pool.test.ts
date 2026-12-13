import { describe, expect, it } from 'vitest';

import { ByokKeyPool } from './key-pool.js';

const KEY_A = { id: 'a' };
const KEY_B = { id: 'b' };
const KEY_C = { id: 'c' };

describe('ByokKeyPool key selection', () => {
  it('rotates through the healthy keys', () => {
    const pool = new ByokKeyPool(() => 1_000);
    const keys = [KEY_A, KEY_B, KEY_C];
    expect(pool.pick('p', keys)?.id).toBe('a');
    expect(pool.pick('p', keys)?.id).toBe('b');
    expect(pool.pick('p', keys)?.id).toBe('c');
    expect(pool.pick('p', keys)?.id).toBe('a');
  });

  it("keeps one provider's rotation out of another's", () => {
    const pool = new ByokKeyPool(() => 1_000);
    expect(pool.pick('one', [KEY_A, KEY_B])?.id).toBe('a');
    expect(pool.pick('two', [KEY_A, KEY_B])?.id).toBe('a');
    expect(pool.pick('one', [KEY_A, KEY_B])?.id).toBe('b');
    expect(pool.pick('two', [KEY_A, KEY_B])?.id).toBe('b');
  });

  it('skips a resting key and continues past it', () => {
    const pool = new ByokKeyPool(() => 1_000);
    const keys = [KEY_A, KEY_B, KEY_C];
    pool.pick('p', keys);
    pool.restKey('p', 'b', 'auth');
    expect(pool.pick('p', keys)?.id).toBe('c');
    expect(pool.pick('p', keys)?.id).toBe('a');
  });

  it('peeks at the next key without moving the rotation', () => {
    const pool = new ByokKeyPool(() => 1_000);
    const keys = [KEY_A, KEY_B];
    expect(pool.peek('p', keys)?.id).toBe('a');
    expect(pool.peek('p', keys)?.id).toBe('a');
    expect(pool.pick('p', keys)?.id).toBe('a');
    expect(pool.pick('p', keys)?.id).toBe('b');
  });

  it('hands out nothing while every key rests', () => {
    const pool = new ByokKeyPool(() => 1_000);
    pool.restKey('p', 'a', 'auth');
    pool.restKey('p', 'b', 'auth');
    expect(pool.pick('p', [KEY_A, KEY_B])).toBeUndefined();
  });

  it('forgets the rotation when the provider is cleared', () => {
    const pool = new ByokKeyPool(() => 1_000);
    pool.pick('p', [KEY_A, KEY_B]);
    pool.clearProvider('p');
    expect(pool.pick('p', [KEY_A, KEY_B])?.id).toBe('a');
  });

  it('starts the rotation at the front when the last key left the list', () => {
    const pool = new ByokKeyPool(() => 1_000);
    pool.pick('p', [KEY_A, KEY_B]);
    expect(pool.pick('p', [KEY_B])?.id).toBe('b');
  });
});