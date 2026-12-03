import type { Path, Point } from './path.ts';
import type { LayoutConstraints, ViaPlan, ViaSettings } from './via-layout.ts';
import { coordinateTolerance, distance } from './path.ts';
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
	guidePath: Path;
	source: string;
	settings: ViaSettings;
	plan: ViaPlan;
	widthChanged: boolean;
	layerChanged: boolean;
	viasUnchanged: boolean;
}

export interface ViaHost {
	read: (settings: ViaSettings) => Promise<BoardSelection>;
	begin: (boardId: string) => Promise<string>;
	changeTrace: (boardId: string, ids: Array<string>, changes: Pick<ViaSettings, 'width' | 'layer'>) => Promise<void>;
	remove: (boardId: string, ids: Array<string>) => Promise<void>;
	create: (boardId: string, net: string, point: Point, settings: ViaSettings) => Promise<string>;
	commit: (group: string, boardId: string) => Promise<boolean>;
	rollback: (group: string) => Promise<boolean>;
}

export type ApplyResult = { status: 'stale'; preview: Preview }
	| { status: 'refresh' }
	| { status: 'applied'; count: number; removed: number; widthChanged: boolean; layerChanged: boolean; layer: number; path: Path };

export function createViaSession(host: ViaHost) {
	let sequence = 0;
	let revision = 0;
	let applying = false;
	let current: { selection: BoardSelection; preview: Preview } | undefined;

	function toPreview(selection: BoardSelection, settings: ViaSettings): Preview {
		const { width, layer } = settings;
		const widthChanged = width !== undefined && selection.path.segments.some(segment => Math.abs(segment.width - width) > 1e-9);
		const layerChanged = layer !== undefined && layer !== selection.layer;
		if ((widthChanged || layerChanged) && selection.widthLocked) {
			throw new Error('导引铜线或所在铜层已锁定，请先在 PCB 中解锁。');
		}
		const path = widthChanged ? { ...selection.path, segments: selection.path.segments.map(segment => ({ ...segment, width })) } : selection.path;
		const plan = planVias(path, settings, selection.constraints);
		const viasUnchanged = plan.placements.length > 0 && plan.placements.length === plan.removals.length && plan.placements.every((point, index) => {
			const via = plan.removals[index];
			return distance(point, via) <= coordinateTolerance && Math.abs(via.hole - settings.hole) <= coordinateTolerance
				&& Math.abs(via.diameter - settings.diameter) <= coordinateTolerance;
		});
		return { token: ++sequence, net: selection.net, layer: selection.layer, path, guidePath: selection.path, source: selection.source, settings, widthChanged, layerChanged, plan, viasUnchanged };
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
			return { status: 'refresh' };
		}
		const saved = current;
		const requested = revision;
		applying = true;
		current = undefined;
		try {
			const settings = saved.preview.settings;
			const selection = await host.read(settings);
			if (requested !== revision) {
				return { status: 'refresh' };
			}
			if (selection.boardId !== saved.selection.boardId) {
				throw new Error('当前 PCB 已切换，请返回原 PCB 或重新打开布孔窗口。');
			}
			const next = toPreview(selection, settings);
			if (selection.source !== saved.selection.source || JSON.stringify(next.plan) !== JSON.stringify(saved.preview.plan)) {
				current = { selection, preview: next };
				return { status: 'stale', preview: next };
			}
			const placements = next.viasUnchanged ? [] : next.plan.placements;
			const removals = next.viasUnchanged ? [] : next.plan.removals;
			if (!placements.length && !next.widthChanged && !next.layerChanged) {
				return { status: 'stale', preview: next };
			}
			const group = await host.begin(selection.boardId);
			if (!group) {
				throw new Error('EDA 未返回命令组。');
			}
			try {
				if (next.widthChanged || next.layerChanged) {
					await host.changeTrace(selection.boardId, selection.lineIds, {
						width: next.widthChanged ? settings.width : undefined,
						layer: next.layerChanged ? settings.layer : undefined,
					});
				}
				if (removals.length) {
					await host.remove(selection.boardId, removals.map(via => via.id));
				}
				for (const point of placements) {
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
			return {
				status: 'applied',
				count: placements.length,
				removed: removals.length,
				widthChanged: next.widthChanged,
				layerChanged: next.layerChanged,
				layer: settings.layer ?? next.layer,
				path: next.path,
			};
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
