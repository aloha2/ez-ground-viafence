import { runViaGroup } from './via-group.ts';

const fixtureName = 'EZ_TASK0';
const reportTitle = 'EZ包地线 · 任务 0';
const fixtureNet = 'GND';
const fixtureLineWidth = 40;
const fixtureHoleDiameter = 12;
const fixtureViaDiameter = 24;

type Point = [x: number, y: number];
interface Snapshot {
	lines: Array<string>;
	vias: Array<string>;
}
interface UndoCheck {
	boardId: string;
	before: Snapshot;
	viaIds: Array<string>;
}

let busy = false;
let pendingNativeUndo: UndoCheck | undefined;

function report(message: string) {
	console.log(`[EZ_TASK0] ${message}`);
	eda.sys_Dialog.showInformationMessage(message, reportTitle);
}

async function runProbe(operation: () => Promise<string>) {
	if (busy) {
		return;
	}
	busy = true;
	try {
		report(await operation());
	}
	catch (error) {
		report(`探针未通过\n${error instanceof Error ? error.message : String(error)}`);
	}
	finally {
		busy = false;
	}
}

async function fixtureBoard(): Promise<string> {
	const [pcb, project] = await Promise.all([eda.dmt_Pcb.getCurrentPcbInfo(), eda.dmt_Project.getCurrentProjectInfo()]);
	const activeDocument = await eda.dmt_SelectControl.getCurrentDocumentInfo();
	if (!pcb || activeDocument?.uuid !== pcb.uuid || (pcb.name !== fixtureName && project?.friendlyName !== fixtureName)) {
		throw new Error(`请打开名称为 ${fixtureName} 的独立测试工程及其 PCB。`);
	}
	return pcb.uuid;
}

async function assertBoard(boardId: string) {
	if (await fixtureBoard() !== boardId) {
		throw new Error('当前 PCB 已切换');
	}
}

function commandGroupAvailable() {
	return typeof eda.pcb_Document.beginCommandGroup === 'function'
		&& typeof eda.pcb_Document.commitCommandGroup === 'function'
		&& typeof eda.pcb_Document.rollbackCommandGroup === 'function';
}

async function snapshot(): Promise<Snapshot> {
	const [lines, vias] = await Promise.all([eda.pcb_PrimitiveLine.getAll(), eda.pcb_PrimitiveVia.getAllPrimitiveId()]);
	return {
		lines: lines.map(line => JSON.stringify(lineData(line))).sort(),
		vias: vias.sort(),
	};
}

function lineData(line: IPCB_PrimitiveLine) {
	return {
		id: line.getState_PrimitiveId(),
		net: line.getState_Net(),
		layer: line.getState_Layer(),
		width: line.getState_LineWidth(),
		start: [line.getState_StartX(), line.getState_StartY()] as Point,
		end: [line.getState_EndX(), line.getState_EndY()] as Point,
	};
}

async function selectedLines() {
	const selection = await eda.pcb_SelectControl.getAllSelectedPrimitives();
	return selection.filter((primitive): primitive is IPCB_PrimitiveLine => primitive.getState_PrimitiveType() === EPCB_PrimitiveType.LINE).map(lineData);
}

async function createFixture(boardId: string) {
	const before = await snapshot();
	if (before.lines.length || before.vias.length) {
		throw new Error('测试 PCB 已有导线或过孔，请选择现有的两段测试线，或使用一块空白测试 PCB。');
	}
	const vertices: Array<Point> = [[1000, 1000], [1160, 1000], [1160, 1120]];
	const ids: Array<string> = [];
	for (let index = 0; index < vertices.length - 1; index++) {
		await assertBoard(boardId);
		const line = await eda.pcb_PrimitiveLine.create(fixtureNet, EPCB_LayerId.TOP, ...vertices[index], ...vertices[index + 1], fixtureLineWidth);
		if (!line) {
			throw new Error(`创建第 ${index + 1} 段测试铜线失败`);
		}
		ids.push(line.getState_PrimitiveId());
	}
	await eda.pcb_SelectControl.doSelectPrimitives(ids);
	await eda.pcb_Document.navigateToCoordinates(1080, 1060);
}

function pointKey(point: Point) {
	return point.join(',');
}

async function fixtureEndpoints(): Promise<Array<Point>> {
	const lines = await selectedLines();
	if (lines.length !== 2 || lines.some(line => line.net !== fixtureNet || line.layer !== EPCB_LayerId.TOP || line.width < fixtureViaDiameter)) {
		throw new Error('请选择两段相连、线宽至少 24 mil 的顶层 GND 测试线。');
	}
	const first = [lines[0].start, lines[0].end];
	const second = [lines[1].start, lines[1].end];
	const endpoints = [...first.filter(point => !second.some(other => pointKey(point) === pointKey(other))), ...second.filter(point => !first.some(other => pointKey(point) === pointKey(other)))];
	if (endpoints.length !== 2 || pointKey(endpoints[0]) === pointKey(endpoints[1])) {
		throw new Error('测试线必须恰好在一个端点相接。');
	}
	const distance = Math.hypot(endpoints[0][0] - endpoints[1][0], endpoints[0][1] - endpoints[1][1]);
	if (distance <= fixtureViaDiameter) {
		throw new Error('两个测试孔位太近。');
	}
	return endpoints;
}

async function runFixtureGroup(boardId: string, mode: 'commit' | 'inject-failure') {
	if (!commandGroupAvailable()) {
		throw new Error('当前编辑器缺少命令组接口。');
	}
	const endpoints = await fixtureEndpoints();
	const before = await snapshot();
	if (before.vias.length) {
		throw new Error('请使用尚未放置过孔的专用测试 PCB。');
	}
	let viaReadback = '';
	const result = await runViaGroup({
		begin: async () => {
			await assertBoard(boardId);
			return (await eda.pcb_Document.beginCommandGroup(reportTitle)).groupId;
		},
		create: async (index) => {
			await assertBoard(boardId);
			const [x, y] = endpoints[index];
			const via = await eda.pcb_PrimitiveVia.create(fixtureNet, x, y, fixtureHoleDiameter, fixtureViaDiameter);
			if (!via || !via.getState_PrimitiveId()) {
				throw new Error(`EDA 未返回第 ${index + 1} 颗过孔`);
			}
			const id = via.getState_PrimitiveId();
			const storedVia = await eda.pcb_PrimitiveVia.get(id);
			if (!storedVia || storedVia.getState_Net() !== fixtureNet
				|| Math.abs(storedVia.getState_X() - x) > 0.01 || Math.abs(storedVia.getState_Y() - y) > 0.01
				|| Math.abs(storedVia.getState_HoleDiameter() - fixtureHoleDiameter) > 0.01
				|| Math.abs(storedVia.getState_Diameter() - fixtureViaDiameter) > 0.01) {
				throw new Error(`第 ${index + 1} 颗过孔的坐标、网络或孔径回读异常`);
			}
			viaReadback = `${storedVia.getState_HoleDiameter()} / ${storedVia.getState_Diameter()} mil`;
			return id;
		},
		commit: async (groupId) => {
			await assertBoard(boardId);
			return eda.pcb_Document.commitCommandGroup(groupId);
		},
		rollback: groupId => eda.pcb_Document.rollbackCommandGroup(groupId),
	}, mode);
	await assertBoard(boardId);
	if (result.status === 'rolled-back') {
		await verifyRestored(before);
	}
	else {
		const after = await snapshot();
		if (after.vias.length !== 2 || result.viaIds.some(id => !after.vias.includes(id))) {
			throw new Error('提交后未能回读两颗测试孔。');
		}
	}
	return { ...result, before, viaReadback };
}

async function verifyRestored(before: Snapshot) {
	const after = await snapshot();
	if (JSON.stringify(after) !== JSON.stringify(before)) {
		throw new Error(`PCB 尚未恢复到测试前状态（走线 ${before.lines.length} → ${after.lines.length}，过孔 ${before.vias.length} → ${after.vias.length}）。`);
	}
}

export function inspectSelection(): Promise<void> {
	return runProbe(async () => {
		const lines = await selectedLines();
		const version = eda.sys_Environment.getEditorCurrentVersion();
		const pcb = await eda.dmt_Pcb.getCurrentPcbInfo();
		const endPoints = lines.map(line => `${line.net} · 层 ${line.layer} · 线宽 ${line.width} mil · (${line.start.join(', ')}) → (${line.end.join(', ')})`);
		return [`编辑器 ${version}`, `PCB ${pcb?.name ?? '未打开'}`, `命令组接口 ${commandGroupAvailable() ? '可调用' : '缺失'}`, ...endPoints, `已选直线 ${lines.length} 段`].join('\n');
	});
}

export function seedTracks(): Promise<void> {
	return runProbe(async () => {
		await createFixture(await fixtureBoard());
		return '已创建并选中两段顶层 GND 直线。预期端点 (1000, 1000) → (1160, 1000) → (1160, 1120)，线宽 40 mil。';
	});
}

export function checkRollback(): Promise<void> {
	return runProbe(async () => {
		const result = await runFixtureGroup(await fixtureBoard(), 'inject-failure');
		return `回滚通过。已写入第一颗孔（${result.viaReadback}）后注入故障，回读确认测试孔已撤回，走线及过孔状态恢复。`;
	});
}

export function checkApiUndo(): Promise<void> {
	return runProbe(async () => {
		const boardId = await fixtureBoard();
		if (typeof eda.pcb_Document.undoLastCommandGroup !== 'function') {
			throw new TypeError('当前编辑器缺少整组撤销 API。');
		}
		const { before, viaReadback } = await runFixtureGroup(boardId, 'commit');
		await assertBoard(boardId);
		if (!(await eda.pcb_Document.undoLastCommandGroup())) {
			throw new Error('整组撤销 API 返回 false。');
		}
		await verifyRestored(before);
		return `API 撤销通过。提交后回读两颗过孔（内径 / 外径 ${viaReadback}），撤销后走线及过孔状态恢复。`;
	});
}

export function placeForNativeUndo(): Promise<void> {
	return runProbe(async () => {
		const boardId = await fixtureBoard();
		const { before, viaIds } = await runFixtureGroup(boardId, 'commit');
		pendingNativeUndo = { boardId, before, viaIds };
		return '两颗测试孔已写入。关闭此提示，给 PCB 画布焦点，按一次 Ctrl+Z，再点击「核验 Ctrl+Z」。';
	});
}

export function verifyNativeUndo(): Promise<void> {
	return runProbe(async () => {
		const check = pendingNativeUndo;
		if (!check) {
			throw new Error('请先执行「写入两孔以测试 Ctrl+Z」。');
		}
		await assertBoard(check.boardId);
		await verifyRestored(check.before);
		pendingNativeUndo = undefined;
		return `Ctrl+Z 核验通过。两颗测试孔（${check.viaIds.join('、')}）均已撤回，原走线完整。`;
	});
}

export async function verifyFixtureApis(): Promise<string> {
	const boardId = await fixtureBoard();
	const saved = await snapshot();
	if (!saved.lines.length) {
		await createFixture(boardId);
	}
	const lines = await selectedLines();
	const expected = [
		['1000,1000', '1160,1000'].sort().join(':'),
		['1160,1000', '1160,1120'].sort().join(':'),
	].sort();
	const actual = lines.map(line => [pointKey(line.start), pointKey(line.end)].sort().join(':')).sort();
	if (JSON.stringify(actual) !== JSON.stringify(expected) || lines.some(line => line.net !== fixtureNet || line.layer !== EPCB_LayerId.TOP || line.width !== fixtureLineWidth)) {
		throw new Error('选中走线的坐标、线宽、铜层或网络与测试板预期不一致。');
	}
	if (typeof eda.pcb_Document.undoLastCommandGroup !== 'function') {
		throw new TypeError('当前编辑器缺少整组撤销 API。');
	}
	const committed = await runFixtureGroup(boardId, 'commit');
	await assertBoard(boardId);
	if (!(await eda.pcb_Document.undoLastCommandGroup())) {
		throw new Error('整组撤销 API 返回 false。');
	}
	await verifyRestored(committed.before);
	const rolledBack = await runFixtureGroup(boardId, 'inject-failure');
	return [
		`编辑器 ${eda.sys_Environment.getEditorCurrentVersion()}`,
		'走线读取通过：两段顶层 GND，线宽 40 mil，端点 (1000, 1000) → (1160, 1000) → (1160, 1120)。',
		`整组 API 撤销通过：提交两颗孔（${committed.viaReadback}），撤销后恢复原走线，过孔数归零。`,
		`失败回滚通过：回读第一颗孔（${rolledBack.viaReadback}）后注入故障，回滚后 PCB 恢复。`,
	].join('\n');
}

export function runScriptProbe(): Promise<void> {
	return runProbe(verifyFixtureApis);
}
