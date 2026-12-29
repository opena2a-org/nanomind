/**
 * onnxruntime-node 1.29.0 and later carry a telemetry client in their native
 * library. It is on unless the process says otherwise, and it uploads events
 * about each session, among them the model file name and hashes of the model,
 * to an address outside this machine. onnxruntime-node 1.24.3 carried none on
 * Linux and macOS. The runtime reads the environment variable below once,
 * when it starts, and with the value `1` it creates no uploader, sends no
 * event and stores no device id.
 *
 * The daemon makes no network call a person did not ask for, so the process
 * that loads the runtime sets the variable before the runtime loads. A value
 * a person has set is left as it is: `ORT_DISABLE_TELEMETRY=0` in the
 * daemon's environment is their choice to leave the runtime's telemetry on.
 *
 * Importing this module applies the default. onnx-engine.ts imports it ahead
 * of onnxruntime-node.
 */

/** The variable onnxruntime reads to turn its telemetry off. */
export const RUNTIME_TELEMETRY_SWITCH = 'ORT_DISABLE_TELEMETRY';

/** Sets the switch to `1` in `env` when it is unset or empty. */
export function turnRuntimeTelemetryOff(env: NodeJS.ProcessEnv = process.env): void {
  if (!env[RUNTIME_TELEMETRY_SWITCH]) env[RUNTIME_TELEMETRY_SWITCH] = '1';
}

turnRuntimeTelemetryOff();
