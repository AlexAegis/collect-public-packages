import type { ExecOutput } from '@actions/exec';
import { redactRegistryCredentials, sanitizeForLog, type ValidatedRegistry } from './validation.js';

export const MAX_CONCURRENT_REGISTRY_CHECKS = 4;

export interface ParsedNpmError {
	code?: string | undefined;
	summary?: string | undefined;
}

const NPM_E404_CODE_LINE = /^npm (?:ERR!|error) code E404\r?$/m;
const NPM_OTHER_CODE_LINE = /^npm (?:ERR!|error) code (?!E404\r?$)\S+/m;
const NPM_ERROR_PREFIX_LINE = /^npm (?:ERR!|error)\b/;

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
};

const isNonEmptyPackageObject = (value: unknown): boolean => {
	return isPlainObject(value) && !('error' in value) && Object.keys(value).length > 0;
};

const extractParsedNpmError = (parsed: unknown): ParsedNpmError | undefined => {
	if (!isPlainObject(parsed) || !('error' in parsed)) {
		return undefined;
	}
	const errorValue = parsed['error'];
	if (typeof errorValue === 'string') {
		return { code: undefined, summary: errorValue };
	}
	if (isPlainObject(errorValue)) {
		return {
			code: typeof errorValue['code'] === 'string' ? errorValue['code'] : undefined,
			summary: typeof errorValue['summary'] === 'string' ? errorValue['summary'] : undefined,
		};
	}
	return { code: undefined, summary: undefined };
};

export const parseNpmJsonError = (stdout: string): ParsedNpmError | undefined => {
	const trimmed = stdout.trim();
	if (!trimmed.startsWith('{')) {
		return undefined;
	}

	try {
		return extractParsedNpmError(JSON.parse(trimmed));
	} catch {
		return undefined;
	}
};

const extractFallbackDetailLine = (stderr: string, stdout: string): string | undefined => {
	const stderrLines = stderr
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	const npmErrorLine = stderrLines.find((line) => NPM_ERROR_PREFIX_LINE.test(line));
	if (npmErrorLine) {
		return npmErrorLine;
	}

	const combinedLines = [
		...stderrLines,
		...stdout
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean),
	];
	return combinedLines.find(
		(line) => line !== '{' && line !== '}' && line !== '[' && line !== ']',
	);
};

const formatFailureDetail = (
	exitCode: number,
	parsedError: ParsedNpmError | undefined,
	output: ExecOutput,
	validatedRegistry: ValidatedRegistry,
): string => {
	if (parsedError?.code || parsedError?.summary) {
		const detail = [parsedError.code, parsedError.summary].filter(Boolean).join(': ');
		const redacted = redactRegistryCredentials(detail, validatedRegistry);
		return `exit code ${exitCode} (${sanitizeForLog(redacted)})`;
	}

	const fallbackLine = extractFallbackDetailLine(output.stderr, output.stdout);
	if (fallbackLine) {
		const redacted = redactRegistryCredentials(fallbackLine, validatedRegistry);
		return `exit code ${exitCode} (${sanitizeForLog(redacted)})`;
	}

	return `exit code ${exitCode}`;
};

export const interpretNpmViewOutput = (
	output: ExecOutput,
	validatedRegistry: ValidatedRegistry,
): { isPublished: boolean } | { errorDetail: string } => {
	if (output.exitCode === 0) {
		const trimmed = output.stdout.trim();
		if (trimmed.length === 0) {
			return { isPublished: false };
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			return { errorDetail: 'exit code 0 (invalid JSON output from npm view)' };
		}

		const parsedError = extractParsedNpmError(parsed);
		if (parsedError) {
			return { errorDetail: formatFailureDetail(0, parsedError, output, validatedRegistry) };
		}

		const isValidResult =
			isNonEmptyPackageObject(parsed) ||
			(Array.isArray(parsed) &&
				parsed.length > 0 &&
				parsed.every((entry) => isNonEmptyPackageObject(entry)));

		if (!isValidResult) {
			return { errorDetail: 'exit code 0 (unexpected JSON output from npm view)' };
		}

		return { isPublished: true };
	}

	const parsedError = parseNpmJsonError(output.stdout);
	const isNotFound =
		parsedError === undefined
			? NPM_E404_CODE_LINE.test(output.stderr) && !NPM_OTHER_CODE_LINE.test(output.stderr)
			: parsedError.code === 'E404';

	if (isNotFound) {
		return { isPublished: false };
	}

	return {
		errorDetail: formatFailureDetail(output.exitCode, parsedError, output, validatedRegistry),
	};
};

export const formatRejectionReason = (reason: unknown): string => {
	return reason instanceof Error ? reason.message : String(reason);
};

export const mapSettledWithConcurrency = async <T, R>(
	items: readonly T[],
	concurrency: number,
	mapper: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> => {
	if (!Number.isInteger(concurrency) || concurrency < 1) {
		throw new RangeError('concurrency must be a positive integer');
	}

	const results: PromiseSettledResult<R>[] = Array.from({ length: items.length });
	const iterator = items.entries();

	const worker = async (): Promise<void> => {
		for (const [index, item] of iterator) {
			try {
				const value = await mapper(item);
				results[index] = { status: 'fulfilled', value };
			} catch (reason) {
				results[index] = { status: 'rejected', reason };
			}
		}
	};

	const workerCount = Math.min(concurrency, items.length);
	await Promise.all(Array.from({ length: workerCount }, () => worker()));
	return results;
};
