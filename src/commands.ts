import type { Path, Point } from './path.ts';
import type { LayoutConstraints, ViaPlan, ViaSettings } from './via-layout.ts';
import { planVias, validateSettings } from './via-layout.ts';

export interface BoardSelection {
	boardId: string;
	net: string;
	layer: number;
	path: Path;
	lineIds: Array<string>;
	widthLocked?: boolean;
	constraints: LayoutConstraints;
	source: string;
}

export interface Preview {
	token: number;
	net: string;
	layer: number;
	path: Path;
	settings: ViaSettings;
	plan: ViaPlan;
	widthChanged: boolean;
}

export interface ViaHost {
	read: (settings: ViaSettings) => Promise<BoardSelection>;
	begin: (boardId: string) => Promise<string>;
	changeWidth: (boardId: string, ids: Array<string>, width: number) => Promise<void>;
	remove: (boardId: string, ids: Array<string>) => Promise<void>;
	create: (boardId: string, net: string, point: Point, settings: ViaSettings) => Promise<string>;
	commit: (group: string, boardId: string) => Promise<boolean>;
	rollback: (group: string) => Promise<boolean>;
}

export type ApplyResult = { status: 'stale'; preview: Preview }
	| { status: 'applied'; count: number; removed: number; widthChanged: boolean };

export function createViaSession(host: ViaHost) {
	let sequence = 0;
	let revision = 0;
	let applying = false;
	let current: { selection: BoardSelection; preview: Preview } | undefined;

	function toPreview(selection: BoardSelection, settings: ViaSettings): Preview {
		const width = settings.width;
		const widthChanged = width !== undefined && selection.path.segments.some(segment => Math.abs(segment.width - width) > 1e-9);
		if (widthChanged && selection.widthLocked) {
			throw new Error('导引包含锁定的线段，请先在 PCB 中解除锁定。');
		}
		const path = widthChanged ? { ...selection.path, segments: selection.path.segments.map(segment => ({ ...segment, width })) } : selection.path;
		return { token: ++sequence, net: selection.net, layer: selection.layer, path, settings, widthChanged, plan: planVias(path, settings, selection.constraints) };
	}

	function invalidate() {
		revision++;
		current = undefined;
	}

	async function preview(settings: ViaSettings): Promise<Preview> {
		if (applying) {
			throw new Error('正在处理上一项操作。');
		}
		invalidate();
		const requested = revision;
		validateSettings(settings);
		const selection = await host.read(settings);
		const result = toPreview(selection, settings);
		if (requested === revision) {
			current = { selection, preview: result };
		}
		return result;
	}

	async function apply(token: number): Promise<ApplyResult> {
		if (applying) {
			throw new Error('正在应用或生成预览。');
		}
		if (!current || current.preview.token !== token) {
			throw new Error('请先生成新的孔位预览。');
		}
		const saved = current;
		const requested = revision;
		applying = true;
		current = undefined;
		try {
			const settings = saved.preview.settings;
			const selection = await host.read(settings);
			if (requested !== revision) {
				throw new Error('导引已变更，请检查最新预览。');
			}
			if (selection.boardId !== saved.selection.boardId) {
				throw new Error('当前 PCB 已切换，请返回原 PCB 或重新打开布孔窗口。');
			}
			const next = toPreview(selection, settings);
			if (selection.source !== saved.selection.source || JSON.stringify(next.plan) !== JSON.stringify(saved.preview.plan)) {
				current = { selection, preview: next };
				return { status: 'stale', preview: next };
			}
			if (!next.plan.placements.length && !next.widthChanged) {
				throw new Error('没有可应用的线宽变更或新过孔。');
			}
			const group = await host.begin(selection.boardId);
			if (!group) {
				throw new Error('EDA 未返回命令组。');
			}
			try {
				if (next.widthChanged && settings.width !== undefined) {
					await host.changeWidth(selection.boardId, selection.lineIds, settings.width);
				}
				if (next.plan.removals.length) {
					await host.remove(selection.boardId, next.plan.removals.map(via => via.id));
				}
				for (const point of next.plan.placements) {
					await host.create(selection.boardId, selection.net, point, settings);
				}
				if (!await host.commit(group, selection.boardId)) {
					throw new Error('EDA 未能提交命令组。');
				}
			}
			catch (error) {
				await rollbackGroup(host, group, error);
				throw error;
			}
			return { status: 'applied', count: next.plan.placements.length, removed: next.plan.removals.length, widthChanged: next.widthChanged };
		}
		finally {
			applying = false;
		}
	}

	return { preview, apply, invalidate, isApplying: () => applying };
}

async function rollbackGroup(host: ViaHost, group: string, cause: unknown): Promise<void> {
	try {
		if (!await host.rollback(group)) {
			throw new Error('EDA 返回失败。');
		}
	}
	catch (error) {
		throw new AggregateError([cause, error], '此次布孔回滚失败，请在原 PCB 检查已放置的过孔。');
	}
}
