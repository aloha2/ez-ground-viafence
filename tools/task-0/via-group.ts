export interface ViaGroupHost {
	begin: () => Promise<string>;
	create: (index: number) => Promise<string>;
	commit: (groupId: string) => Promise<boolean>;
	rollback: (groupId: string) => Promise<boolean>;
}

export async function runViaGroup(host: ViaGroupHost, mode: 'commit' | 'inject-failure') {
	const groupId = await host.begin();
	if (!groupId) {
		throw new Error('EDA 未返回命令组 ID');
	}
	const viaIds: Array<string> = [];
	const simulatedFailure = new Error('第一颗孔写入后的模拟故障');
	try {
		viaIds.push(await host.create(0));
		if (mode === 'inject-failure') {
			throw simulatedFailure;
		}
		viaIds.push(await host.create(1));
		if (!(await host.commit(groupId))) {
			throw new Error('EDA 未提交命令组');
		}
		return { status: 'committed' as const, viaIds };
	}
	catch (error) {
		try {
			if (!(await host.rollback(groupId))) {
				throw new Error('EDA 返回 false');
			}
		}
		catch (rollbackError) {
			throw new AggregateError([error, rollbackError], `命令组 ${groupId} 回滚失败：${String(rollbackError)}`);
		}
		if (error !== simulatedFailure) {
			throw error;
		}
		return { status: 'rolled-back' as const, viaIds };
	}
}
