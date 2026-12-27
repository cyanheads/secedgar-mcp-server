/**
 * @fileoverview `readToolGates()`, the pre-`createApp()` read of the settings that shape
 *   the tool list, two switches (#197), the save folder (#375), and the mirror (#371): blank or
 *   unset takes the default, and an invalid value is left to `getServerConfig()` in `setup()`
 *   to report.
 * @module tests/config/server-config
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerConfig, readToolGates } from '@/config/server-config.js';

beforeEach(() => {
  // Bun loads the developer's own .env into the suite.
  vi.stubEnv('EDGAR_SAVE_DIR', undefined);
  vi.stubEnv('EDGAR_MIRROR_ENABLED', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** Set both switches; `undefined` deletes the variable. */
function gates(drop: string | undefined, clamp: string | undefined) {
  vi.stubEnv('EDGAR_DATAFRAME_DROP_ENABLED', drop);
  vi.stubEnv('EDGAR_CLAMP_OVERSIZED_LIMITS', clamp);
  const { mirrorEnabled, ...others } = readToolGates();
  expect(mirrorEnabled).toBe(false);
  return others;
}

describe('readToolGates', () => {
  it.each([
    ['unset', undefined, undefined, { dataframeDropEnabled: false, clampOversizedLimits: true }],
    ['blank', '', '  ', { dataframeDropEnabled: false, clampOversizedLimits: true }],
    ['flipped', 'true', 'false', { dataframeDropEnabled: true, clampOversizedLimits: false }],
    ['spelled out', 'on', 'no', { dataframeDropEnabled: true, clampOversizedLimits: false }],
  ])('reads %s switches', (_case, drop, clamp, expected) => {
    expect(gates(drop, clamp)).toEqual(expected);
  });

  it('reads an invalid switch as its default and leaves the failure to the full parse', () => {
    expect(gates(undefined, 'maybe')).toEqual({
      dataframeDropEnabled: false,
      clampOversizedLimits: true,
    });
    expect(() => getServerConfig()).toThrow(/EDGAR_CLAMP_OVERSIZED_LIMITS/);
  });

  it.each([
    ['true', true],
    ['false', false],
    ['', false],
    // Off here, and the full parse then names the variable.
    ['maybe', false],
  ])('reads EDGAR_MIRROR_ENABLED=%j as %s', (value, on) => {
    vi.stubEnv('EDGAR_MIRROR_ENABLED', value);
    expect(readToolGates().mirrorEnabled).toBe(on);
  });

  it('does not read any other server variable', () => {
    vi.stubEnv('EDGAR_RATE_LIMIT_RPS', '99');
    expect(gates('false', 'true')).toEqual({
      dataframeDropEnabled: false,
      clampOversizedLimits: true,
    });
  });

  it.each([
    ['an absolute path', '/Users/me/Filings', '/Users/me/Filings'],
    ['one with spaces and a closing slash', '/Users/me/My Filings/', '/Users/me/My Filings'],
    ['a path under the home folder', '~/Filings', join(homedir(), 'Filings')],
    ['the home folder', '~/', homedir()],
    ['a blank', '  ', undefined],
    ['a placeholder its host never filled in', `\${user_config.EDGAR_SAVE_DIR}`, undefined],
  ])('reads EDGAR_SAVE_DIR as %s', (_case, value, saveDir) => {
    vi.stubEnv('EDGAR_SAVE_DIR', value);
    expect(readToolGates().saveDir).toBe(saveDir);
  });

  it.each(['Filings', './Filings', '../Filings', '~', '~other/Filings'])(
    'leaves the relative EDGAR_SAVE_DIR %s to the full parse, which names the variable',
    (value) => {
      vi.stubEnv('EDGAR_USER_AGENT', 'test test@example.com');
      vi.stubEnv('EDGAR_SAVE_DIR', value);
      expect(gates('false', 'true').saveDir).toBeUndefined();
      expect(() => getServerConfig()).toThrow(/EDGAR_SAVE_DIR.*absolute path/s);
    },
  );
});
