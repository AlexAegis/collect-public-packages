import type { ExecOutput } from '@actions/exec';
import type { WorkspacePackage } from '@alexaegis/workspace-tools';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const setOutputMock = vi.hoisted(() => vi.fn());
const setSecretMock = vi.hoisted(() => vi.fn());
const infoMock = vi.hoisted(() => vi.fn());
const errorMock = vi.hoisted(() => vi.fn());
const setFailedMock = vi.hoisted(() => vi.fn());
const getInputMock = vi.hoisted(() => vi.fn());
const startGroupMock = vi.hoisted(() => vi.fn());
const endGroupMock = vi.hoisted(() => vi.fn());
const getExecOutputMock = vi.hoisted(() => vi.fn());
const collectWorkspacePackagesMock = vi.hoisted(() => vi.fn());

vi.mock('@actions/core', () => {
	return {
		endGroup: endGroupMock,
		error: errorMock,
		getInput: getInputMock,
		info: infoMock,
		setFailed: setFailedMock,
		setOutput: setOutputMock,
		setSecret: setSecretMock,
		startGroup: startGroupMock,
	};
});

vi.mock('@actions/exec', () => {
	return {
		getExecOutput: getExecOutputMock,
	};
});

vi.mock('@alexaegis/workspace-tools', async (importOriginal) => {
	const original = await importOriginal<typeof import('@alexaegis/workspace-tools')>();
	return {
		...original,
		collectWorkspacePackages: collectWorkspacePackagesMock,
	};
});

const PUBLISHED_OUTPUT: ExecOutput = {
	exitCode: 0,
	stdout: JSON.stringify({ name: 'pkg', version: '1.0.0' }),
	stderr: '',
};

const workspacePackage = (
	name: unknown,
	version: unknown,
	pathSuffix = 'pkg',
): WorkspacePackage => {
	const packagePath = `/repo/packages/${pathSuffix}`;
	return {
		packageJson: {
			private: false,
			...(name === undefined ? {} : { name: name as string }),
			...(version === undefined ? {} : { version: version as string }),
		},
		packageJsonPath: `${packagePath}/package.json`,
		packageKind: 'regular',
		packagePath,
		packagePathFromRootPackage: packagePath.replace('/repo/', ''),
	};
};

const flushAction = async (): Promise<void> => {
	await new Promise<void>((resolve) => {
		setImmediate(resolve);
	});
};

const runAction = async (): Promise<void> => {
	await import('./index.js');
	await flushAction();
};

const outputsByName = (): Record<string, unknown> => {
	const outputs: Record<string, unknown> = {};
	for (const [name, value] of setOutputMock.mock.calls as [string, unknown][]) {
		expect(outputs).not.toHaveProperty(name);
		outputs[name] = value;
	}
	return outputs;
};

beforeEach(() => {
	getInputMock.mockReturnValue('');
	getExecOutputMock.mockResolvedValue(PUBLISHED_OUTPUT);
	collectWorkspacePackagesMock.mockResolvedValue([]);
});

afterEach(() => {
	vi.resetAllMocks();
	vi.resetModules();
});

describe('action hardening and concurrency', () => {
	it('should mask deduplicated registry credentials and strip them from logs and errors', async () => {
		getInputMock.mockReturnValue('https://tok:tok@registry.example.test/npm');
		collectWorkspacePackagesMock.mockRejectedValue(
			new Error('failed contacting https://tok:tok@registry.example.test/npm\n::error::x'),
		);

		await runAction();

		const secretCalls = (setSecretMock.mock.calls as [string][]).map(([value]) => value);
		expect(secretCalls.filter((value) => value === 'tok')).toHaveLength(1);
		expect(infoMock).toHaveBeenCalledWith('- registry: https://registry.example.test/npm');
		expect(setFailedMock).toHaveBeenCalledWith(
			String.raw`error happened while interpreting the workspace: failed contacting https://registry.example.test/npm\n::error::x`,
		);
	});

	it('should fail immediately on an invalid registry input without logging raw input', async () => {
		getInputMock.mockReturnValue('https://registry.example.test\n::error::injected');
		collectWorkspacePackagesMock.mockResolvedValue([workspacePackage('foo', '1.0.0', 'foo')]);

		await runAction();

		expect(setFailedMock).toHaveBeenCalledWith(
			expect.stringContaining('registry input must not contain whitespace or control'),
		);
		expect(infoMock).not.toHaveBeenCalled();
		expect(collectWorkspacePackagesMock).not.toHaveBeenCalled();
		expect(getExecOutputMock).not.toHaveBeenCalled();
	});

	it('should reject invalid names and versions before npm exec, exclude invalid names and pass -- for valid packages', async () => {
		collectWorkspacePackagesMock.mockResolvedValue([
			workspacePackage('--version', '1.0.0', 'dash'),
			workspacePackage('bad-ver', '1.0.0 --registry https://attacker.example', 'bad-ver'),
			workspacePackage('evil\n::error::injected', '1.0.0', 'evil'),
			workspacePackage('::stop-commands::end', '1.0.0', 'cmd'),
			workspacePackage('http://evil.example/pkg', '1.0.0', 'ssrf'),
			workspacePackage('../evil', '1.0.0', 'dotdot'),
			workspacePackage('valid-pkg', '1.2.3', 'valid-pkg'),
		]);

		await runAction();

		expect(getExecOutputMock).toHaveBeenCalledTimes(1);
		expect(getExecOutputMock).toHaveBeenCalledWith(
			'npm',
			['view', '--json', '--', 'valid-pkg@1.2.3'],
			{ ignoreReturnCode: true, silent: true },
		);
		for (const [line] of infoMock.mock.calls as [string][]) {
			expect(line).not.toMatch(/[\r\n]/);
			expect(line.trimStart().startsWith('::')).toBe(false);
		}
		expect(outputsByName()['public_package_names']).toEqual(['bad-ver', 'valid-pkg']);
		expect(outputsByName()['already_published_package_names']).toEqual(['valid-pkg']);
	});

	it('should omit public_package_names when every discovered package has an invalid name', async () => {
		collectWorkspacePackagesMock.mockResolvedValue([
			workspacePackage('--version', '1.0.0', 'dash'),
			workspacePackage('::stop-commands::end', '1.0.0', 'cmd'),
		]);

		await runAction();

		expect(getExecOutputMock).not.toHaveBeenCalled();
		expect(outputsByName()).not.toHaveProperty('public_packages');
		expect(outputsByName()).not.toHaveProperty('public_package_names');
	});

	it('should handle non-string name and version fields without failing valid packages', async () => {
		collectWorkspacePackagesMock.mockResolvedValue([
			workspacePackage(['a'], '1.0.0', 'array-name'),
			workspacePackage(123, '1.0.0', 'num-name'),
			workspacePackage('num-version', 123, 'num-version'),
			workspacePackage('valid-pkg', '1.0.0', 'valid-pkg'),
		]);

		await runAction();

		expect(setFailedMock).not.toHaveBeenCalled();
		expect(errorMock).toHaveBeenCalledWith(
			'version field must be a string in package.json at /repo/packages/num-version',
		);
		expect(getExecOutputMock).toHaveBeenCalledTimes(1);
		expect(outputsByName()['public_packages']).toEqual([
			expect.objectContaining({ package_name: 'valid-pkg', is_published: true }),
		]);
		expect(outputsByName()['already_published_package_names']).toEqual(['valid-pkg']);
	});

	it('should bound concurrent npm view calls and preserve output and log order under out-of-order completion', async () => {
		const packages = Array.from({ length: 8 }, (_, index) =>
			workspacePackage(`pkg-${index}`, '1.0.0', `pkg-${index}`),
		);
		collectWorkspacePackagesMock.mockResolvedValue(packages);

		let inFlight = 0;
		let maxInFlight = 0;
		let startedCount = 0;
		const resolvers: (() => void)[] = [];
		let notifyFourStarted: (() => void) | undefined;
		const fourStarted = new Promise<void>((resolve) => {
			notifyFourStarted = resolve;
		});

		getExecOutputMock.mockImplementation(() => {
			inFlight += 1;
			startedCount += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			return new Promise<ExecOutput>((resolve) => {
				resolvers.push(() => {
					inFlight -= 1;
					resolve(PUBLISHED_OUTPUT);
				});
				if (startedCount === 4) {
					notifyFourStarted?.();
				}
			});
		});

		const importPromise = import('./index.js');
		await fourStarted;
		expect(inFlight).toBe(4);
		expect(maxInFlight).toBe(4);
		expect(getExecOutputMock).toHaveBeenCalledTimes(4);

		while (startedCount < 8 || inFlight > 0) {
			const next = resolvers.pop();
			if (next) {
				next();
			}
			await flushAction();
		}
		await importPromise;

		const expectedNames = packages.map((pkg) => pkg.packageJson.name);
		expect(maxInFlight).toBe(4);
		expect(getExecOutputMock).toHaveBeenCalledTimes(8);
		expect(outputsByName()['already_published_package_names']).toEqual(expectedNames);

		const npmOutputLines = (infoMock.mock.calls as [string][])
			.map(([line]) => line)
			.filter((line) => line.endsWith(': published'));
		expect(npmOutputLines).toEqual(expectedNames.map((name) => `- ${name}@1.0.0: published`));
		expect(startGroupMock.mock.calls.length).toBeGreaterThan(0);
		expect(endGroupMock.mock.calls.length).toBe(startGroupMock.mock.calls.length);
	});

	it('should always close log groups even when logging throws inside a group', async () => {
		collectWorkspacePackagesMock.mockResolvedValue([
			workspacePackage('valid-pkg', '1.0.0', 'valid-pkg'),
		]);
		infoMock.mockImplementation((line: string) => {
			if (line === '- valid-pkg') {
				throw new Error('stdout broken pipe');
			}
		});

		await runAction();

		expect(setFailedMock).toHaveBeenCalledWith(
			'error happened while interpreting the workspace: stdout broken pipe',
		);
		expect(startGroupMock.mock.calls.length).toBeGreaterThan(0);
		expect(endGroupMock.mock.calls.length).toBe(startGroupMock.mock.calls.length);
	});
});
