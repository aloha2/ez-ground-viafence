import assert from 'node:assert/strict';
// eslint-disable-next-line test/no-import-node-test -- 使用 Node.js 自带的测试运行器。
import { test } from 'node:test';

import { runViaGroup } from './via-group.ts';

function fixture() {
	const calls: Array<string> = [];
	return {
		calls,
		host: {
			begin: async () => {
				calls.push('begin');
				return 'test-group';
			},
			create: async (index: number) => {
				calls.push(`create-${index}`);
				return `via-${index}`;
			},
			commit: async () => {
				calls.push('commit');
				return true;
			},
			rollback: async () => {
				calls.push('rollback');
				return true;
			},
		},
	};
}

test('两颗过孔写入同一命令组', async () => {
	const { calls, host } = fixture();
	assert.deepEqual(await runViaGroup(host, 'commit'), { status: 'committed', viaIds: ['via-0', 'via-1'] });
	assert.deepEqual(calls, ['begin', 'create-0', 'create-1', 'commit']);
});

test('第一颗写入后的模拟故障触发回滚', async () => {
	const { calls, host } = fixture();
	assert.deepEqual(await runViaGroup(host, 'inject-failure'), { status: 'rolled-back', viaIds: ['via-0'] });
	assert.deepEqual(calls, ['begin', 'create-0', 'rollback']);
});

test('SDK 真正写入失败时回滚并保留原错误', async () => {
	const { calls, host } = fixture();
	const sdkError = new Error('create failed');
	const originalCreate = host.create;
	host.create = async (index) => {
		if (index === 1) {
			throw sdkError;
		}
		return originalCreate(index);
	};
	await assert.rejects(runViaGroup(host, 'commit'), error => error === sdkError);
	assert.deepEqual(calls, ['begin', 'create-0', 'rollback']);
});

test('提交失败且回滚失败时报告恢复错误', async () => {
	const { host } = fixture();
	host.commit = async () => false;
	host.rollback = async () => false;
	await assert.rejects(runViaGroup(host, 'commit'), /回滚失败/);
});
