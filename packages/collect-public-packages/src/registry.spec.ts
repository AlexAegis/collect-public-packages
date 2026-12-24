import { describe, expect, it } from 'vitest';
import {
	formatRejectionReason,
	interpretNpmViewOutput,
	mapSettledWithConcurrency,
	parseNpmJsonError,
} from './registry.js';
import { validateRegistry } from './validation.js';

describe('registry output and concurrency helpers', () => {
	it('should parse structured npm JSON errors and ignore non-error JSON', () => {
		expect(parseNpmJsonError('')).toBeUndefined();
		expect(parseNpmJsonError('not json')).toBeUndefined();
		expect(parseNpmJsonError('{bad json')).toBeUndefined();
		expect(parseNpmJsonError('{"name":"foo"}')).toBeUndefined();
		expect(parseNpmJsonError('{"error":"string"}')).toEqual({
			code: undefined,
			summary: 'string',
		});
		expect(parseNpmJsonError('{"error":123}')).toEqual({
			code: undefined,
			summary: undefined,
		});
		expect(parseNpmJsonError('{"error":{"code":123,"summary":null}}')).toEqual({
			code: undefined,
			summary: undefined,
		});
		expect(parseNpmJsonError('{"error":{"code":"E404","summary":"404 Not Found"}}')).toEqual({
			code: 'E404',
			summary: '404 Not Found',
		});
	});

	it('should validate exit-0 stdout as non-empty package JSON without error payloads', () => {
		const registry = validateRegistry('https://user:secret@registry.example.test/npm');

		expect(
			interpretNpmViewOutput({ exitCode: 0, stdout: '{"name":"foo"}', stderr: '' }, registry),
		).toEqual({ isPublished: true });
		expect(
			interpretNpmViewOutput(
				{ exitCode: 0, stdout: '[{"name":"foo","version":"1.0.0"}]', stderr: '' },
				registry,
			),
		).toEqual({ isPublished: true });
		expect(
			interpretNpmViewOutput({ exitCode: 0, stdout: ' \n', stderr: '' }, registry),
		).toEqual({ isPublished: false });
		expect(
			interpretNpmViewOutput({ exitCode: 0, stdout: 'not valid json', stderr: '' }, registry),
		).toEqual({ errorDetail: 'exit code 0 (invalid JSON output from npm view)' });
		expect(
			interpretNpmViewOutput(
				{
					exitCode: 0,
					stdout: '{"error":{"code":"E500","summary":"Internal error"}}',
					stderr: '',
				},
				registry,
			),
		).toEqual({ errorDetail: 'exit code 0 (E500: Internal error)' });
		expect(
			interpretNpmViewOutput(
				{
					exitCode: 0,
					stdout: '{"error":"Unauthorized at https://user:secret@registry.example.test/npm"}',
					stderr: '',
				},
				registry,
			),
		).toEqual({
			errorDetail: 'exit code 0 (Unauthorized at https://registry.example.test/npm)',
		});
		expect(
			interpretNpmViewOutput({ exitCode: 0, stdout: '{"error":true}', stderr: '' }, registry),
		).toEqual({ errorDetail: 'exit code 0 ({"error":true})' });

		for (const unexpected of ['null', '[]', '{}', 'false', '[{}]', '[{"error":"boom"}]']) {
			expect(
				interpretNpmViewOutput({ exitCode: 0, stdout: unexpected, stderr: '' }, registry),
			).toEqual({ errorDetail: 'exit code 0 (unexpected JSON output from npm view)' });
		}
	});

	it('should classify E404 strictly from JSON code or exact npm error code stderr line', () => {
		const registry = validateRegistry('https://user:secret@registry.example.test/npm');

		expect(
			interpretNpmViewOutput(
				{
					exitCode: 1,
					stdout: '{"error":{"code":"E404","summary":"Not Found"}}',
					stderr: '',
				},
				registry,
			),
		).toEqual({ isPublished: false });
		expect(
			interpretNpmViewOutput(
				{ exitCode: 1, stdout: '', stderr: 'npm ERR! code E404\r\nnpm ERR! 404 Not Found' },
				registry,
			),
		).toEqual({ isPublished: false });
		expect(
			interpretNpmViewOutput(
				{
					exitCode: 1,
					stdout: '',
					stderr: 'npm error code E503\nnpm error my-E404-pkg unavailable',
				},
				registry,
			),
		).toEqual({ errorDetail: 'exit code 1 (npm error code E503)' });
		expect(
			interpretNpmViewOutput(
				{
					exitCode: 1,
					stdout: '',
					stderr: 'npm error code E503\nnpm error code E404',
				},
				registry,
			),
		).toEqual({ errorDetail: 'exit code 1 (npm error code E503)' });
		expect(
			interpretNpmViewOutput(
				{
					exitCode: 1,
					stdout: '{"error":{"summary":"Unauthorized"}}',
					stderr: 'npm error code E404',
				},
				registry,
			),
		).toEqual({ errorDetail: 'exit code 1 (Unauthorized)' });
	});

	it('should redact registry credentials from error.code, error.summary and fallback lines', () => {
		const registry = validateRegistry('https://user:secret@registry.example.test/npm');

		expect(
			interpretNpmViewOutput(
				{
					exitCode: 1,
					stdout: '{"error":{"code":"https://user:secret@registry.example.test/npm","summary":"failed with secret"}}',
					stderr: '',
				},
				registry,
			),
		).toEqual({
			errorDetail: 'exit code 1 (https://registry.example.test/npm: failed with ***)',
		});
		expect(
			interpretNpmViewOutput(
				{
					exitCode: 1,
					stdout: '{"error":{"code":"E401","summary":"GET https://user:secret@registry.example.test/npm"}}',
					stderr: 'npm error code E404',
				},
				registry,
			),
		).toEqual({
			errorDetail: 'exit code 1 (E401: GET https://registry.example.test/npm)',
		});
		expect(
			interpretNpmViewOutput(
				{ exitCode: 1, stdout: '{"error":{"code":"E429"}}', stderr: '' },
				registry,
			),
		).toEqual({ errorDetail: 'exit code 1 (E429)' });
		expect(
			interpretNpmViewOutput(
				{
					exitCode: 1,
					stdout: '',
					stderr: 'npm notice New version available\nnpm error network at https://user:secret@registry.example.test/npm',
				},
				registry,
			),
		).toEqual({
			errorDetail: 'exit code 1 (npm error network at https://registry.example.test/npm)',
		});
		expect(
			interpretNpmViewOutput(
				{ exitCode: 2, stdout: '{\n  "detail": "plain failure"\n}', stderr: '' },
				registry,
			),
		).toEqual({ errorDetail: 'exit code 2 ("detail": "plain failure")' });
		expect(interpretNpmViewOutput({ exitCode: 1, stdout: '{}', stderr: '' }, registry)).toEqual(
			{ errorDetail: 'exit code 1 ({})' },
		);
		expect(interpretNpmViewOutput({ exitCode: 1, stdout: '', stderr: '' }, registry)).toEqual({
			errorDetail: 'exit code 1',
		});
	});

	it('should format Error and non-Error rejection reasons', () => {
		expect(formatRejectionReason(new Error('boom'))).toBe('boom');
		expect(formatRejectionReason('plain reason')).toBe('plain reason');
		expect(formatRejectionReason(42)).toBe('42');
	});

	it('should validate concurrency and settle empty and rejecting inputs', async () => {
		await expect(
			mapSettledWithConcurrency([], 0, (value: number) => Promise.resolve(value)),
		).rejects.toThrow(RangeError);
		await expect(
			mapSettledWithConcurrency([], -1, (value: number) => Promise.resolve(value)),
		).rejects.toThrow(RangeError);
		await expect(
			mapSettledWithConcurrency([], 1.5, (value: number) => Promise.resolve(value)),
		).rejects.toThrow(RangeError);
		await expect(
			mapSettledWithConcurrency([], NaN, (value: number) => Promise.resolve(value)),
		).rejects.toThrow(RangeError);

		expect(
			await mapSettledWithConcurrency([], 4, (value: number) => Promise.resolve(value)),
		).toEqual([]);

		const settled = await mapSettledWithConcurrency([1, 2, 3], 2, (value) =>
			value === 2 ? Promise.reject(new Error('two failed')) : Promise.resolve(value * 10),
		);
		expect(settled).toEqual([
			{ status: 'fulfilled', value: 10 },
			{ status: 'rejected', reason: new Error('two failed') },
			{ status: 'fulfilled', value: 30 },
		]);
	});
});
