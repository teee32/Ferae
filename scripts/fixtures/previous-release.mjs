import assert from 'node:assert/strict';
import baselines from '../../docs/api/baselines.json' with { type: 'json' };

// The unmodified consumer, SQL upgrade and benchmark must exercise one
// published SDK and service revision reachable in this repository.
const releases = baselines.filter(row => row.previousClient);
assert.equal(releases.length, 1, 'Select exactly one previous client in the contract registry');
export const previousRelease = releases[0].commit;
assert.match(previousRelease, /^[0-9a-f]{40}$/u);
