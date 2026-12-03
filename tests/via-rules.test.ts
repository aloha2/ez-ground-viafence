import assert from 'node:assert/strict';
// eslint-disable-next-line test/no-import-node-test -- Use the project's Node.js test runner.
import { test } from 'node:test';

import { resolveViaRule } from '../src/via-rules.ts';

const configuration = {
	config: {
		Physics: {
			'Via Size': {
				viaSize: { isSetDefault: true, unit: 'mil', form: { viaInnerdiameterDefault: 8, viaOuterdiameterDefault: 16 } },
				guard: { editName: 'Guard vias', unit: 'mm', form: { viaInnerdiameterDefault: 0.2, viaOuterdiameterDefault: 0.5 } },
				classVia: { unit: 'mil', form: { viaInnerdiameterDefault: 12, viaOuterdiameterDefault: 24 } },
			},
		},
	},
};

test('reads the marked default of the active PCB and converts the actual rule unit', () => {
	assert.deepEqual(resolveViaRule(configuration, [{ 'type': 'net', 'name': 'GND', 'Via Size': 'default' }], [], 'GND'), {
		scope: 'board',
		name: 'viaSize',
		hole: 0.2032,
		diameter: 0.4064,
	});
});

test('an explicit net assignment takes priority, followed by the net class', () => {
	const classes = [{ name: 'Ground', nets: ['GND'] }];
	const assignments = [{ 'type': 'netClass', 'name': 'Ground', 'Via Size': 'classVia' }];
	const rule = resolveViaRule(configuration, assignments, classes, 'GND');
	assert.equal(rule?.scope, 'netClass');
	assert.equal(rule.name, 'classVia');
	assert.ok(Math.abs(rule.hole - 0.3048) < 1e-9);
	assert.ok(Math.abs(rule.diameter - 0.6096) < 1e-9);
	assert.deepEqual(resolveViaRule(configuration, [...assignments, { 'type': 'net', 'name': 'GND', 'Via Size': 'guard' }], classes, 'GND'), {
		scope: 'net',
		name: 'Guard vias',
		hole: 0.2,
		diameter: 0.5,
	});
});

test('missing or malformed rules require manual dimensions', () => {
	assert.equal(resolveViaRule(configuration, [{ 'type': 'net', 'name': 'GND', 'Via Size': 'missing' }], [], 'GND'), undefined);
	assert.equal(resolveViaRule(undefined, [], [], 'GND'), undefined);
});
