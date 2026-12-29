import { describe, it } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { RUNTIME_TELEMETRY_SWITCH, turnRuntimeTelemetryOff } from './runtime-telemetry.ts';

const SRC = fileURLToPath(new URL('.', import.meta.url));
const ENGINE = join(SRC, 'onnx-engine.ts');

/** The module specifiers `file` imports, in source order. */
function importsOf(file: string): string[] {
  const source = readFileSync(join(SRC, file), 'utf-8');
  return [...source.matchAll(/^\s*import\s[^;]*?['"]([^'"]+)['"]|^\s*import\s*['"]([^'"]+)['"]|\b(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)/gm)]
    .map((m) => m[1] ?? m[2] ?? m[3]);
}

const SWITCH_MODULE = join(SRC, 'runtime-telemetry.ts');

/** What the switch reads in a process that has imported `module`. */
function switchAfterImporting(module: string, value: string | undefined): string {
  const env = { ...process.env };
  delete env[RUNTIME_TELEMETRY_SWITCH];
  if (value !== undefined) env[RUNTIME_TELEMETRY_SWITCH] = value;
  const run = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      '--input-type=module',
      '-e',
      `await import(${JSON.stringify(pathToFileURL(module).href)});` +
        `process.stdout.write(String(process.env[${JSON.stringify(RUNTIME_TELEMETRY_SWITCH)}]));`,
    ],
    { env, encoding: 'utf-8' },
  );
  assert.strictEqual(run.status, 0, run.stderr);
  return run.stdout;
}

describe('the telemetry of onnxruntime-node', () => {
  it('is switched off by ORT_DISABLE_TELEMETRY=1 when the variable is unset or empty', () => {
    assert.strictEqual(RUNTIME_TELEMETRY_SWITCH, 'ORT_DISABLE_TELEMETRY');
    for (const env of [{}, { ORT_DISABLE_TELEMETRY: '' }] as NodeJS.ProcessEnv[]) {
      turnRuntimeTelemetryOff(env);
      assert.deepStrictEqual(env, { ORT_DISABLE_TELEMETRY: '1' });
    }
  });

  it('is left as a person set it', () => {
    for (const value of ['0', 'false', '1', 'yes']) {
      const env: NodeJS.ProcessEnv = { ORT_DISABLE_TELEMETRY: value };
      turnRuntimeTelemetryOff(env);
      assert.deepStrictEqual(env, { ORT_DISABLE_TELEMETRY: value });
    }
  });

  it('is switched off in a process that loads onnx-engine.ts with the variable unset', () => {
    assert.strictEqual(switchAfterImporting(ENGINE, undefined), '1');
    assert.strictEqual(switchAfterImporting(ENGINE, ''), '1');
  });

  // This one imports the switch alone: the runtime is not loaded with its
  // telemetry left on, so the test sends nothing.
  it('is left at ORT_DISABLE_TELEMETRY=0 in a process that starts with it', () => {
    assert.strictEqual(switchAfterImporting(SWITCH_MODULE, '0'), '0');
  });

  it('is switched off before onnxruntime-node loads: onnx-engine.ts imports the switch first', () => {
    const imports = importsOf('onnx-engine.ts');
    const switchAt = imports.indexOf('./runtime-telemetry.ts');
    const runtimeAt = imports.indexOf('onnxruntime-node');
    assert.notStrictEqual(switchAt, -1, 'onnx-engine.ts imports ./runtime-telemetry.ts');
    assert.notStrictEqual(runtimeAt, -1, 'onnx-engine.ts imports onnxruntime-node');
    assert.ok(switchAt < runtimeAt, 'the import of ./runtime-telemetry.ts comes before the import of onnxruntime-node');
  });

  it('has one way in: no other source file of the daemon imports onnxruntime-node', () => {
    const others = readdirSync(SRC)
      .filter((file) => /\.[cm]?ts$/.test(file) && !/\.test\.[cm]?ts$/.test(file) && file !== 'onnx-engine.ts')
      .filter((file) => importsOf(file).some((specifier) => /^onnxruntime-/.test(specifier)));
    assert.deepStrictEqual(others, []);
  });
});
