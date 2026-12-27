/**
 * @fileoverview Startup of the server entry (`src/index.ts`). An invalid server variable fails
 *   through the framework's configuration banner, naming the variable, instead of an uncaught
 *   throw before `createApp()` (#197); and `secedgar_save_document` is on over stdio with a save
 *   folder, and nowhere else (#375). Spawns the entry under Bun, which runs it from source.
 * @module tests/index
 */

import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/**
 * Run the entry with `env` layered on this process's, stdin closed after `input`, bounded at
 * 20 s. A server that starts is stopped once its output holds `until`.
 */
function startServer(
  env: Record<string, string>,
  { input = '', until }: { input?: string; until?: string } = {},
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('bun', ['src/index.ts'], {
      cwd: ROOT,
      env: { ...process.env, MCP_TRANSPORT_TYPE: 'stdio', ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 20_000,
    });
    // A server that fails to start closes the pipe first.
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      if (until && output.includes(until)) child.kill();
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });
}

describe('server entry startup', () => {
  it('fails an invalid EDGAR_RATE_LIMIT_RPS through the configuration banner, naming the variable', async () => {
    const { code, output } = await startServer({ EDGAR_RATE_LIMIT_RPS: '99' });

    expect(code).toBe(1);
    expect(output).toContain('Configuration error — server failed to start');
    expect(output).toContain('EDGAR_RATE_LIMIT_RPS (rateLimitRps)');
    // An uncaught throw prints its stack frames; the banner keeps them behind DEBUG=true.
    expect(output).not.toMatch(/^\s+at \S/m);
  }, 30_000);

  it('fails a relative EDGAR_SAVE_DIR the same way', async () => {
    const { code, output } = await startServer({
      EDGAR_USER_AGENT: 'test test@example.com',
      EDGAR_SAVE_DIR: 'Filings',
    });

    expect(code).toBe(1);
    expect(output).toContain('Configuration error — server failed to start');
    expect(output).toContain('EDGAR_SAVE_DIR (saveDir)');
    expect(output).toContain('Must be an absolute path');
    expect(output).not.toMatch(/^\s+at \S/m);
  }, 30_000);

  it.each([
    ['stdio', tmpdir(), true],
    ['stdio', '', false],
    ['http', tmpdir(), false],
    ['http', '', false],
  ])(
    'over %s with EDGAR_SAVE_DIR=%j lists secedgar_save_document: %s',
    async (transport, saveDir, listed) => {
      const { output } = await startServer(
        {
          EDGAR_USER_AGENT: 'test test@example.com',
          EDGAR_SAVE_DIR: saveDir,
          MCP_LOG_LEVEL: 'info',
          MCP_TRANSPORT_TYPE: transport,
          // The suite's own value, `test`, silences the log.
          NODE_ENV: 'development',
        },
        // Logged with both lists before the transport opens.
        { until: 'Core services constructed' },
      );
      const line = output.split('\n').find((l) => l.includes('Core services constructed')) ?? '{}';
      const { disabledTools, tools } = JSON.parse(line) as Record<string, string[] | undefined>;

      expect(tools?.includes('secedgar_save_document')).toBe(listed);
      expect(disabledTools?.includes('secedgar_save_document')).toBe(!listed);
    },
    30_000,
  );

  it.each([
    ['true', true],
    ['', false],
  ])(
    'with EDGAR_MIRROR_ENABLED=%j lists secedgar_screen_insider_trades: %s (#371)',
    async (mirror, listed) => {
      const { output } = await startServer(
        {
          EDGAR_USER_AGENT: 'test test@example.com',
          EDGAR_MIRROR_ENABLED: mirror,
          EDGAR_MIRROR_PATH: `${tmpdir()}/secedgar-index-test-mirror`,
          MCP_LOG_LEVEL: 'info',
          NODE_ENV: 'development',
        },
        { until: 'Core services constructed' },
      );
      const line = output.split('\n').find((l) => l.includes('Core services constructed')) ?? '{}';
      const { disabledTools, tools } = JSON.parse(line) as Record<string, string[] | undefined>;

      expect(tools?.includes('secedgar_screen_insider_trades')).toBe(listed);
      expect(disabledTools?.includes('secedgar_screen_insider_trades')).toBe(!listed);
    },
    30_000,
  );

  it.each([
    [tmpdir(), 'true', true],
    ['', '', false],
  ])(
    'names a gated tool in its instructions only while the tool is on (EDGAR_SAVE_DIR=%j, EDGAR_MIRROR_ENABLED=%j)',
    async (saveDir, mirror, named) => {
      const initialize = {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test', version: '0' },
        },
      };
      const { output } = await startServer(
        {
          EDGAR_USER_AGENT: 'test test@example.com',
          EDGAR_SAVE_DIR: saveDir,
          EDGAR_MIRROR_ENABLED: mirror,
          EDGAR_MIRROR_PATH: `${tmpdir()}/secedgar-index-test-mirror`,
        },
        { input: `${JSON.stringify(initialize)}\n` },
      );
      const line = output.split('\n').find((l) => l.includes('"instructions"')) ?? '{}';
      const { result } = JSON.parse(line) as { result?: { instructions: string } };

      expect(result?.instructions).toContain('secedgar_get_filing_facts');
      expect(result?.instructions.includes('secedgar_save_document')).toBe(named);
      expect(result?.instructions.includes('secedgar_screen_insider_trades')).toBe(named);
    },
    30_000,
  );
});
