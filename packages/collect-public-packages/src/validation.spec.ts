import { describe, expect, it } from 'vitest';
import {
	hasControlOrWhitespace,
	isValidPackageName,
	isValidPackageVersion,
	redactRegistryCredentials,
	sanitizeForLog,
	validateRegistry,
} from './validation.js';

describe('package and registry validation', () => {
	it('should validate strict npm package names and reject unsafe values', () => {
		expect(isValidPackageName('foo')).toBe(true);
		expect(isValidPackageName('@scope/pkg.name_1-2')).toBe(true);
		expect(isValidPackageName('a'.repeat(214))).toBe(true);

		expect(isValidPackageName('')).toBe(false);
		expect(isValidPackageName('a'.repeat(215))).toBe(false);
		expect(isValidPackageName('--version')).toBe(false);
		expect(isValidPackageName('.hidden')).toBe(false);
		expect(isValidPackageName('_private')).toBe(false);
		expect(isValidPackageName('@.scope/pkg')).toBe(false);
		expect(isValidPackageName('@scope/.pkg')).toBe(false);
		expect(isValidPackageName('@scope/')).toBe(false);
		expect(isValidPackageName('@/pkg')).toBe(false);
		expect(isValidPackageName('../evil')).toBe(false);
		expect(isValidPackageName('foo..bar')).toBe(false);
		expect(isValidPackageName('http://evil.example/pkg')).toBe(false);
		expect(isValidPackageName('file:../evil')).toBe(false);
		expect(isValidPackageName('::stop-commands::end')).toBe(false);
		expect(isValidPackageName('a/b/c')).toBe(false);
		expect(isValidPackageName('foo@1.0.0')).toBe(false);
	});

	it('should validate strict exact SemVer 2.0.0 versions and reject ranges, tags and oversized inputs', () => {
		expect(isValidPackageVersion('1.0.0')).toBe(true);
		expect(isValidPackageVersion('0.0.1')).toBe(true);
		expect(isValidPackageVersion('2.1.0-alpha.1')).toBe(true);
		expect(isValidPackageVersion('1.0.0-0.3.7+build.123')).toBe(true);
		expect(isValidPackageVersion('1.0.0-01a')).toBe(true);
		expect(isValidPackageVersion(`1.0.0+${'a'.repeat(250)}`)).toBe(true);

		expect(isValidPackageVersion('')).toBe(false);
		expect(isValidPackageVersion(`1.0.0+${'a'.repeat(251)}`)).toBe(false);
		expect(isValidPackageVersion('1.0.0-01')).toBe(false);
		expect(isValidPackageVersion('*')).toBe(false);
		expect(isValidPackageVersion('^1.0.0')).toBe(false);
		expect(isValidPackageVersion('~1.0.0')).toBe(false);
		expect(isValidPackageVersion('>=1.0.0')).toBe(false);
		expect(isValidPackageVersion('latest')).toBe(false);
		expect(isValidPackageVersion('v1.0.0')).toBe(false);
		expect(isValidPackageVersion('01.0.0')).toBe(false);
		expect(isValidPackageVersion('npm:other@1.0.0')).toBe(false);
		expect(isValidPackageVersion('https://evil.example/pkg.tgz')).toBe(false);
		expect(isValidPackageVersion('::error::boom')).toBe(false);
		expect(isValidPackageVersion('1.0.0 --registry https://attacker.example')).toBe(false);
	});

	it('should detect ASCII, C1 and Unicode line-separator control chars and escape them for logs', () => {
		const nel = String.fromCodePoint(0x85);
		const csi = String.fromCodePoint(0x9b);
		const lineSep = String.fromCodePoint(0x20_28);
		const paraSep = String.fromCodePoint(0x20_29);

		expect(hasControlOrWhitespace('clean-value')).toBe(false);
		expect(hasControlOrWhitespace('has space')).toBe(true);
		expect(hasControlOrWhitespace('line\nbreak')).toBe(true);
		expect(hasControlOrWhitespace('del\u{7F}char')).toBe(true);
		expect(hasControlOrWhitespace(`c1${nel}char`)).toBe(true);
		expect(hasControlOrWhitespace(`c1${csi}char`)).toBe(true);
		expect(hasControlOrWhitespace(`sep${lineSep}char`)).toBe(true);
		expect(hasControlOrWhitespace(`sep${paraSep}char`)).toBe(true);

		expect(sanitizeForLog('@scope/pkg')).toBe('@scope/pkg');
		expect(sanitizeForLog(`a\r\nb\u{1B}c\u{7F}d${nel}${csi}${lineSep}${paraSep}`)).toBe(
			String.raw`a\r\nb\u{1b}c\u{7f}d\u{85}\u{9b}\u{2028}\u{2029}`,
		);
	});

	it('should reject invalid, non-http, parser-differential, query and fragment registries without leaking secrets', () => {
		expect(validateRegistry('')).toEqual({ raw: '', display: '', secrets: [] });
		expect(validateRegistry('http://localhost:4873')).toEqual({
			raw: 'http://localhost:4873',
			display: 'http://localhost:4873',
			secrets: [],
		});

		expect(() => validateRegistry('not-a-url')).toThrow('valid http or https URL');
		expect(() => validateRegistry('file:///tmp/registry')).toThrow('http or https protocol');
		expect(() => validateRegistry('ftp://registry.example.test')).toThrow(
			'http or https protocol',
		);

		let protocolError: unknown;
		try {
			validateRegistry('mysecret123:pass@registry.example.com');
		} catch (error_) {
			protocolError = error_;
		}
		expect(protocolError).toBeInstanceOf(Error);
		expect((protocolError as Error).message).toContain('http or https protocol');
		expect((protocolError as Error).message).not.toContain('mysecret123');

		for (const malformedUrl of [
			'https:/user:pass@registry.example.test',
			'https:user:pass@registry.example.test',
			'https:///user:pass@registry.example.test',
			'http:////user:pass@registry.example.test',
			String.raw`https:\\user:pass@registry.example.test`,
			String.raw`https://user:pass@registry.example.test\@evil.com`,
		]) {
			expect(() => validateRegistry(malformedUrl)).toThrow('valid http or https URL');
		}

		expect(() => validateRegistry('https://registry.example.test --userconfig=/tmp')).toThrow(
			'whitespace or control characters',
		);
		expect(() => validateRegistry('https://registry.example.test\n::error::x')).toThrow(
			'whitespace or control characters',
		);

		for (const queryOrHashUrl of [
			'https://registry.example.test/?token=secret-query-token',
			'https://registry.example.test/#secret-fragment',
			'https://registry.example.test/?',
			'https://registry.example.test/#',
			'https://user:pass@registry.example.test?',
		]) {
			let caught: unknown;
			try {
				validateRegistry(queryOrHashUrl);
			} catch (error_) {
				caught = error_;
			}
			expect(caught).toBeInstanceOf(Error);
			expect((caught as Error).message).toContain('query parameters or fragments');
			expect((caught as Error).message).not.toContain('secret-query-token');
			expect((caught as Error).message).not.toContain('secret-fragment');
			expect((caught as Error).message).not.toContain('user:pass');
		}
	});

	it('should deduplicate credentials, sort longest-first and skip single-char standalone secrets', () => {
		const singleChar = validateRegistry('https://x:super-secret@registry.example.test');
		expect(singleChar.display).toBe('https://registry.example.test/');
		expect(singleChar.secrets).not.toContain('x');
		expect(singleChar.secrets).toContain('x:super-secret');
		expect(singleChar.secrets).toContain('super-secret');
		expect(singleChar.secrets).toContain('https://x:super-secret@registry.example.test/');
		expect(singleChar.secrets).toContain('https://x:super-secret@registry.example.test');
		expect(
			redactRegistryCredentials(
				'unexpected error from https://x:super-secret@registry.example.test/pkg for x:super-secret',
				singleChar,
			),
		).toBe('unexpected error from https://registry.example.test/pkg for ***');

		const httpRedirect = validateRegistry('http://x@registry.example.test');
		expect(
			redactRegistryCredentials(
				'redirected from http://x@registry.example.test to https://x@registry.example.test/pkg',
				httpRedirect,
			),
		).toBe('redirected from http://registry.example.test to https://registry.example.test/pkg');

		const substring = validateRegistry('https://my-secret-user:secret@registry.example.test/');
		expect(substring.secrets.indexOf('my-secret-user')).toBeLessThan(
			substring.secrets.indexOf('secret'),
		);
		expect(
			redactRegistryCredentials('auth failed for my-secret-user using secret', substring),
		).toBe('auth failed for *** using ***');

		const duplicate = validateRegistry('https://tok:tok@registry.example.test/npm');
		expect(duplicate.secrets.filter((value) => value === 'tok')).toHaveLength(1);

		const malformedPercent = validateRegistry('https://u:bad%ZZ@registry.example.test/');
		expect(malformedPercent.secrets).toContain('bad%ZZ');
		expect(malformedPercent.secrets).not.toContain('u');

		const malformedPassword = validateRegistry(
			'https://user-name:bad%ZZ@registry.example.test/',
		);
		expect(redactRegistryCredentials('auth failed for user-name', malformedPassword)).toBe(
			'auth failed for ***',
		);

		const tokenOnly = validateRegistry('https://token-only@registry.example.test/');
		expect(tokenOnly.secrets).toContain('token-only');

		const encodedTokenOnly = validateRegistry('https://to%2fken@registry.example.test/');
		expect(redactRegistryCredentials('auth failed for to/ken', encodedTokenOnly)).toBe(
			'auth failed for ***',
		);
	});

	it('should mask and redact percent-case variants, IPv6, uppercase host with port and slashless paths', () => {
		const plain = validateRegistry('https://registry.example.test');
		expect(redactRegistryCredentials('unchanged', plain)).toBe('unchanged');

		const percentCase = validateRegistry('https://user:p%2fass@registry.example.test/npm');
		expect(percentCase.secrets).toContain('p%2fass');
		expect(percentCase.secrets).toContain('p%2Fass');
		expect(percentCase.secrets).toContain('p/ass');
		expect(
			redactRegistryCredentials(
				'GET https://user:p%2Fass@registry.example.test/npm p%2fass p%2Fass p/ass',
				percentCase,
			),
		).toBe('GET https://registry.example.test/npm *** *** ***');

		const unencoded = validateRegistry('https://user:p+ss@registry.example.test/');
		expect(redactRegistryCredentials('auth failed for p%2Bss', unencoded)).toBe(
			'auth failed for ***',
		);

		const ipv6 = validateRegistry('http://user:ipv6-pass@[2001:0db8::1]:4873/npm');
		expect(
			redactRegistryCredentials(
				'GET http://user:ipv6-pass@[2001:0db8::1]:4873/npm and http://user:ipv6-pass@[2001:db8::1]:4873/npm',
				ipv6,
			),
		).toBe('GET http://[2001:0db8::1]:4873/npm and http://[2001:db8::1]:4873/npm');

		const upperHostPort = validateRegistry('https://user:port-pass@REGISTRY.EXAMPLE.TEST:443');
		expect(
			redactRegistryCredentials(
				'GET https://user:port-pass@REGISTRY.EXAMPLE.TEST:443/pkg and https://user:port-pass@registry.example.test/pkg',
				upperHostPort,
			),
		).toBe('GET https://REGISTRY.EXAMPLE.TEST:443/pkg and https://registry.example.test/pkg');
		expect(
			redactRegistryCredentials('GET https://other@Registry.Example.Test/pkg', upperHostPort),
		).toBe('GET https://Registry.Example.Test/pkg');
	});
});
