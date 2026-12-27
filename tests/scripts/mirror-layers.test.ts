/**
 * @fileoverview The layer names the `mirror:*` scripts take as arguments.
 * @module tests/scripts/mirror-layers
 */

import { describe, expect, it } from 'vitest';
import { layersFromArgs } from '../../scripts/_mirror-context.js';

describe('layersFromArgs', () => {
  it('reads named layers in the order they sync, and none as every layer', () => {
    expect(layersFromArgs(['insiders', '13f', '13f'])).toEqual(['13f', 'insiders']);
    expect(layersFromArgs([])).toBeUndefined();
  });

  it('refuses a name no layer has, listing the ones there are', () => {
    expect(() => layersFromArgs(['13f', '13F', 'facts'])).toThrow(
      'Unknown mirror layer 13F, facts. Name one or more of tickers, companyfacts, 13f, insiders, or none for all of them.',
    );
  });
});
