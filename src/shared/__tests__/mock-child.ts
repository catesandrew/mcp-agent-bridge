import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { vi } from "vitest";

export interface SpawnOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface SpawnRecord {
  command: string;
  args: string[];
  options: SpawnOptions;
  stdin: string;
  kill: ReturnType<typeof vi.fn>;
}

/** A `spawn` stand-in that records each call. `reply: null` never exits. */
export function recordingSpawn(records: SpawnRecord[], reply: () => string | null) {
  return (command: string, args: string[], options: SpawnOptions = {}) => {
    const stdin = new PassThrough();
    const record: SpawnRecord = { command, args, options, stdin: "", kill: vi.fn() };
    stdin.on("data", (chunk: Buffer) => {
      record.stdin += chunk.toString();
    });
    records.push(record);
    const proc = Object.assign(new EventEmitter(), {
      stdin,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: record.kill,
    });
    const output = reply();
    if (output !== null) {
      setTimeout(() => {
        proc.stdout.end(output);
        setTimeout(() => proc.emit("close", 0), 5);
      }, 1);
    }
    return proc;
  };
}
