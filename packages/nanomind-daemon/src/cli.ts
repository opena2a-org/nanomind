#!/usr/bin/env node

import { NanoMindDaemon, DEFAULT_CONFIG, isLoopbackAddress } from './server.js';
import { OnnxProcessEngine } from './onnx-process-engine.js';
import { errorMessage } from './error-message.js';
import { existsSync, readFileSync, writeFileSync, rmSync, unlinkSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const STATE_DIR = join(homedir(), '.nanomind');
const PID_FILE = join(STATE_DIR, 'daemon.pid');
const PACKAGE_JSON_PATH = join(__dirname, '..', 'package.json');

const command = process.argv[2] ?? 'help';

if (command === '--version' || command === '-v') {
  const version = JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf-8')).version;
  console.log(version);
  process.exit(0);
}
if (command === '--help' || command === '-h') {
  printUsage();
  process.exit(0);
}

async function main(): Promise<void> {
  switch (command) {
    case 'start':
      await startDaemon();
      break;
    case 'stop':
      await stopDaemon();
      break;
    case 'status':
      await showStatus();
      break;
    case 'help':
      printUsage();
      break;
    default:
      console.error(`Unknown command: ${command}`);
      printUsage();
      process.exit(1);
  }
}

async function startDaemon(): Promise<void> {
  // Check if already running
  if (existsSync(PID_FILE)) {
    const pid = parseInt(readFileSync(PID_FILE, 'utf-8').trim(), 10);
    try {
      // This process's own number was written by an earlier daemon: in a
      // container the daemon is process 1 at every start.
      if (pid !== process.pid) {
        process.kill(pid, 0); // Check if process exists
        console.error(`Daemon already running (PID ${pid}). Use 'stop' first.`);
        process.exit(1);
      }
    } catch {
      // No such process
    }
    // Stale PID file, clean up
    unlinkSync(PID_FILE);
  }

  const port = parseInt(process.env['NANOMIND_PORT'] ?? String(DEFAULT_CONFIG.httpPort), 10);
  // An IP address. An empty value counts as unset; start() rejects any other
  // value that is not an address.
  const httpHost = process.env['NANOMIND_LISTEN_HOST'] || DEFAULT_CONFIG.httpHost;
  const ipcPath = process.env['NANOMIND_IPC_PATH'] || DEFAULT_CONFIG.ipcPath;
  const idleSeconds = parseInt(process.env['MODEL_IDLE_UNLOAD_SECONDS'] ?? String(DEFAULT_CONFIG.idleUnloadSeconds), 10);

  // Auto-download is enabled by default. Operators in air-gapped or
  // network-restricted environments can disable it via the
  // `--no-download` flag or the `NANOMIND_NO_AUTO_DOWNLOAD=1` env var;
  // the daemon then expects the model artifacts pre-staged in the model
  // directory and exits non-zero if any are missing.
  const noAutoDownload =
    process.argv.includes('--no-download') ||
    process.env['NANOMIND_NO_AUTO_DOWNLOAD'] === '1';

  // The model directory is ~/.nanomind/models/ unless NANOMIND_MODEL_DIR
  // names another one. An empty value counts as unset.
  const modelDir = process.env['NANOMIND_MODEL_DIR'] || undefined;

  const daemon = new NanoMindDaemon({
    httpPort: port,
    httpHost,
    ipcPath,
    idleUnloadSeconds: idleSeconds,
    engine: new OnnxProcessEngine({ noAutoDownload, modelDir }),
  });

  daemon.on('started', ({ port, ipcPath }: { port: number; ipcPath: string }) => {
    // Write PID file
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(PID_FILE, String(process.pid));

    const urlHost = httpHost.includes(':') ? `[${httpHost}]` : httpHost;
    console.log(`NanoMind daemon started on http://${urlHost}:${port}`);
    if (!isLoopbackAddress(httpHost)) {
      console.error(`Warning: listening on ${httpHost}, which is not loopback. The daemon has no sign-in: keep it on a private network.`);
    }
    console.log(`Unix socket: ${ipcPath}`);
    console.log(`PID: ${process.pid}`);
    console.log(`Model idle unload: ${idleSeconds}s`);
    console.log(`Max concurrent: ${DEFAULT_CONFIG.maxConcurrent}`);
  });

  daemon.on('model_loaded', () => {
    console.log('Model loaded into memory');
  });

  daemon.on('idle_unload', () => {
    console.log('Model unloaded (idle timeout)');
  });

  // Graceful shutdown
  const shutdown = async () => {
    console.log('\nShutting down...');
    await daemon.stop();
    if (existsSync(PID_FILE)) unlinkSync(PID_FILE);
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await daemon.start();
}

async function stopDaemon(): Promise<void> {
  if (!existsSync(PID_FILE)) {
    console.log('Daemon is not running');
    return;
  }

  const pid = parseInt(readFileSync(PID_FILE, 'utf-8').trim(), 10);
  try {
    process.kill(pid, 'SIGTERM');
    console.log(`Sent SIGTERM to daemon (PID ${pid})`);
  } catch {
    console.log(`Daemon (PID ${pid}) is not running. Cleaning up PID file.`);
  }

  rmSync(PID_FILE, { force: true });
}

async function showStatus(): Promise<void> {
  const port = parseInt(process.env['NANOMIND_PORT'] ?? String(DEFAULT_CONFIG.httpPort), 10);

  try {
    const resp = await fetch(`http://127.0.0.1:${port}/v1/status`);
    if (resp.ok) {
      const status = await resp.json();
      console.log('NanoMind Daemon Status:');
      console.log(`  Running:      ${status.running}`);
      console.log(`  Port:         ${status.port}`);
      console.log(`  Active tasks: ${status.activeTasks}`);
      console.log(`  Model loaded: ${status.modelLoaded}`);
      console.log(`  Uptime:       ${Math.round(status.uptime / 1000)}s`);
      // A daemon older than the refusal counter does not report it.
      if (status.refusals) {
        console.log(`  Refused:      ${status.refusals.rateLimited} rate limited, ${status.refusals.queueFull} queue full`);
      }
    } else {
      console.log('Daemon returned error:', resp.status);
    }
  } catch {
    // Check PID file
    if (existsSync(PID_FILE)) {
      const pid = readFileSync(PID_FILE, 'utf-8').trim();
      console.log(`Daemon PID file exists (PID ${pid}) but not responding on port ${port}`);
    } else {
      console.log('Daemon is not running');
    }
  }
}

function printUsage(): void {
  console.log(`
NanoMind Daemon - Persistent inference server

Usage:
  nanomind-daemon start [--no-download]   Start the daemon
  nanomind-daemon stop                    Stop the daemon
  nanomind-daemon status                  Show daemon status
  nanomind-daemon help                    Show this message

Options:
  --no-download                Do not fetch missing model artifacts from
                               HuggingFace; fail if any are absent. For
                               air-gapped environments.

Environment:
  NANOMIND_PORT                HTTP port (default: 47200)
  NANOMIND_IPC_PATH            Unix socket path (default: ${DEFAULT_CONFIG.ipcPath})
  MODEL_IDLE_UNLOAD_SECONDS    Unload model after N seconds idle (default: 300)
  NANOMIND_NO_AUTO_DOWNLOAD    Set to "1" to disable auto-download
                               (equivalent to --no-download)
  NANOMIND_MODEL_DIR           Directory the model files are read from and
                               downloaded to (default: ~/.nanomind/models/)

Model:
  Pre-staged at ~/.nanomind/models/ (or NANOMIND_MODEL_DIR if set).
  Missing files are streamed from huggingface.co/opena2a/nanomind-security-classifier
  and verified against SHA-256 on first start. Subsequent starts use
  the cached files.

API:
  POST http://127.0.0.1:47200/v1/infer
    Body: { intent, input, context: { agentId, driftScore, declaredPurpose }, priority }
    Response: { intent, result, confidence, attackClass, classification, evidence?, latencyMs, modelVersion }
      evidence is the raw model label, sent when the model returns one.
      remediation is reserved: the daemon does not send it.

  GET  http://127.0.0.1:47200/v1/status
  GET  http://127.0.0.1:47200/health
  GET  http://127.0.0.1:47200/health/ready
    200 while the model is loaded, or was released after the idle timeout
    and reloads on the next request; 503 when a model load has failed

  The same routes are served over the Unix socket (mode 0600, owner only):
    curl --unix-socket ${DEFAULT_CONFIG.ipcPath} http://localhost/v1/status
`.trim());
}

main().catch((err) => {
  console.error('Fatal:', err instanceof Error ? errorMessage(err) : err);
  process.exit(1);
});
