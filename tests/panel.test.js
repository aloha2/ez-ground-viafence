import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
// eslint-disable-next-line test/no-import-node-test -- Use the project's Node.js test runner.
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const code = readFileSync(new URL('../iframe/panel.js', import.meta.url), 'utf8');
const path = {
	vertices: [{ x: 0, y: 0 }, { x: 2, y: 0 }],
	segments: [{ start: { x: 0, y: 0 }, end: { x: 2, y: 0 }, width: 0.8 }],
	length: 2,
	closed: false,
};
const rule = { name: 'viaSize', scope: 'board', hole: 0.2032, diameter: 0.4064 };

function fixture(ready) {
	const elements = new Map();
	const topics = new Map();
	const timers = new Map();
	const requests = [];
	let timerId = 0;
	const noOp = () => {};
	function element(selector) {
		if (!elements.has(selector)) {
			const events = new Map();
			const element = {
				events,
				value: '',
				clientWidth: 500,
				clientHeight: 170,
				addEventListener: (event, fn) => events.set(event, fn),
				toggleAttribute: noOp,
				removeAttribute: noOp,
				replaceChildren: noOp,
				append: noOp,
				getContext: () => new Proxy({}, { get: () => noOp }),
			};
			elements.set(selector, element);
		}
		return elements.get(selector);
	}
	const reply = (request, value) => topics.get('ez-ground-vias.v5.reply')({ id: request.id, value });
	runInNewContext(code, {
		document: {
			querySelector: element,
			querySelectorAll: () => [],
			getElementById: id => element(`#${id}`),
			createElement: () => ({ value: '', textContent: '' }),
		},
		window: {
			addEventListener: noOp,
			setTimeout(fn, delay) {
				timers.set(++timerId, { fn, delay });
				return timerId;
			},
			clearTimeout: id => timers.delete(id),
		},
		eda: {
			sys_MessageBus: {
				subscribe(topic, callback) {
					topics.set(topic, callback);
					return { cancel: () => topics.delete(topic) };
				},
				publish(_topic, request) {
					requests.push(request);
					if (request.action === 'ready') {
						reply(request, ready);
					}
				},
			},
		},
		ResizeObserver: class {
			observe() {}
		},
		matchMedia: () => ({ matches: false }),
	});
	return {
		requests,
		reply,
		element,
		update: event => topics.get('ez-ground-vias.v5.event')(event),
		input(key, value) {
			element(`#${key}`).value = String(value);
			element(`#${key}`).valueAsNumber = value;
			element('#settings').events.get('input')({ target: { id: key } });
		},
		tickPreview() {
			for (const [id, timer] of timers) {
				if (timer.delay === 150) {
					timers.delete(id);
					timer.fn();
				}
			}
		},
	};
}

const settle = () => new Promise(resolve => setImmediate(resolve));

function previewResult(request, token) {
	return { token, path, settings: request.settings, plan: { placements: [{ x: 0, y: 0 }], skipped: [], removals: [], overhangCount: 0, largestGap: 2 } };
}

test('empty selection exposes picking and displays project sizing in mil', async () => {
	const page = fixture({ rule });
	await settle();
	assert.equal(page.element('#pick').disabled, false);
	assert.equal(page.element('#selection').textContent, '未选地线');
	assert.equal(page.element('#hole').value, '8.0');
	assert.equal(page.element('#diameter').value, '16.0');
	assert.equal(page.element('#pitch').value, '100.0');
	assert.equal(page.element('#clearance').value, '20.0');
	assert.equal(page.element('#apply').disabled, true);
	assert.equal(page.requests.length, 1);
});

test('unit changes preserve the preview and rapid edits only enable the newest result', async () => {
	const page = fixture({ drawing: false, path, rule, net: 'GND', layer: 1 });
	await settle();
	page.tickPreview();
	const first = page.requests.at(-1);
	assert.equal(first.action, 'preview');
	assert.equal(first.settings.hole, 0.2032);
	page.input('pitch', 37);
	page.input('pitch', 40.02);
	page.tickPreview();
	assert.equal(page.requests.at(-1), first);
	page.reply(first, previewResult(first, 1));
	await settle();
	assert.equal(page.element('#apply').disabled, true);
	const latest = page.requests.at(-1);
	assert.equal(latest.action, 'preview');
	assert.ok(Math.abs(latest.settings.pitch - 1.016) < 1e-9);
	page.reply(latest, previewResult(latest, 2));
	await settle();
	assert.equal(page.element('#apply').disabled, false);
	const select = page.element('#unit');
	select.value = 'mm';
	select.events.get('change')();
	assert.equal(page.element('#pitch').value, '1.0');
	assert.equal(page.element('#hole').value, '0.2');
	page.element('#apply').events.get('click')();
	assert.equal(page.requests.at(-1).action, 'apply');
	assert.equal(page.requests.at(-1).token, 2);
});

test('deleting the guide while a preview is pending clears it and lets a new guide preview immediately', async () => {
	const state = { path, rule, net: 'GND', layer: 1 };
	const page = fixture(state);
	await settle();
	page.tickPreview();
	const obsolete = page.requests.at(-1);
	assert.equal(obsolete.action, 'preview');
	assert.equal(page.element('#pick').disabled, false);
	page.update({ action: 'guideRemoved', message: '原导引已删除，请重新拾取地线。' });
	assert.equal(page.element('#selection').textContent, '未选地线');
	assert.equal(page.element('#apply').disabled, true);
	page.element('#pick').events.get('click')();
	assert.equal(page.requests.at(-1).action, 'pick');
	page.reply(page.requests.at(-1));
	await settle();
	page.update({ action: 'guide', state: { ...state, net: 'AGND' } });
	page.tickPreview();
	const latest = page.requests.at(-1);
	assert.notEqual(latest, obsolete);
	assert.equal(latest.action, 'preview');
	page.reply(latest, previewResult(latest, 2));
	await settle();
	page.reply(obsolete, previewResult(obsolete, 1));
	await settle();
	assert.match(page.element('#selection').textContent, /^AGND/);
	page.element('#apply').events.get('click')();
	assert.equal(page.requests.at(-1).token, 2);
});

test('previews editable line width and the old-via removal count before applying', async () => {
	const page = fixture({ path, rule, net: 'GND', layer: 1 });
	await settle();
	assert.equal(page.element('#width').disabled, false);
	page.input('width', 40);
	page.tickPreview();
	const request = page.requests.at(-1);
	assert.equal(request.action, 'preview');
	assert.ok(Math.abs(request.settings.width - 1.016) < 1e-9);
	const preview = previewResult(request, 1);
	preview.plan.removals.push({ id: 'old', x: 0.5, y: 0, diameter: 0.8 });
	preview.widthChanged = true;
	page.reply(request, preview);
	await settle();
	assert.equal(page.element('#apply').textContent, '重新布孔');
	assert.equal(page.element('#remove-count').textContent, '移除旧孔 1');
	page.element('#apply').events.get('click')();
	assert.equal(page.requests.at(-1).action, 'apply');
});

test('shows a nonblocking overhang warning and displays rounded rule diameters without changing the rule', async () => {
	const preciseRule = { ...rule, hole: 0.305, diameter: 0.61 };
	const page = fixture({ path, rule: preciseRule, net: 'GND', layer: 1 });
	await settle();
	assert.equal(page.element('#hole').value, '12.0');
	assert.equal(page.element('#diameter').value, '24.0');
	page.tickPreview();
	const request = page.requests.at(-1);
	assert.equal(request.settings.hole, 0.305);
	assert.equal(request.settings.diameter, 0.61);
	const preview = previewResult(request, 1);
	preview.plan.overhangCount = 1;
	page.reply(request, preview);
	await settle();
	assert.equal(page.element('#width-warning').hidden, false);
	assert.match(page.element('#width-warning').textContent, /1 颗/);
	assert.equal(page.element('#apply').disabled, false);
});

test('copper removal is a separate action after holes have been placed', async () => {
	const page = fixture({ path, rule, net: 'GND', layer: 1 });
	await settle();
	page.tickPreview();
	const preview = page.requests.at(-1);
	page.reply(preview, previewResult(preview, 1));
	await settle();
	page.element('#apply').events.get('click')();
	const apply = page.requests.at(-1);
	assert.equal(apply.action, 'apply');
	page.reply(apply, { status: 'applied', count: 1, removed: 0, widthChanged: false });
	await settle();
	assert.match(page.element('#selection').textContent, /^GND/);
	assert.equal(page.requests.at(-1), apply);
	const remove = page.element('#remove-guide');
	assert.equal(remove.disabled, false);
	remove.events.get('click')();
	const request = page.requests.at(-1);
	assert.equal(request.action, 'removeGuide');
	assert.equal(remove.disabled, true);
	page.reply(request, '已移除 1 段导引铜线。');
	await settle();
	assert.equal(page.element('#selection').textContent, '未选地线');
	assert.equal(remove.disabled, true);
	assert.equal(page.element('#pick').disabled, false);
});
