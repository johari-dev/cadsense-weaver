import * as NodeModule from "node:module";
import * as Context from "effect/Context";
const KERNEL32 = "t3-peb-kernel32";
const NTDLL = "t3-peb-ntdll";
const PROCESS_QUERY_INFORMATION_VM_READ = 0x0410;
const PROCESS_BASIC_INFORMATION_BYTES = 48;
const PROCESS_PARAMETERS_BYTES = 0x3f8;
const MAX_ENV_BYTES = 0x400000;

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

export interface WindowsProcessEnvironment {
  readonly parentPid: number;
  /** The variable's value, or null when the process does not have it. */
  readonly value: string | null;
  readonly commandLine: string;
}

/** Lazily loads `ffi-rs` and opens kernel32/ntdll on first use; returns null if unavailable. */
export const NativeBinding = Context.Reference<typeof import("ffi-rs") | null>(
  "t3/process/windowsProcessEnvironment/NativeBinding",
  {
    defaultValue: () => {
      try {
        const loaded = requireForFfi("ffi-rs") as typeof import("ffi-rs");
        loaded.open({ library: KERNEL32, path: "kernel32.dll" });
        loaded.open({ library: NTDLL, path: "ntdll.dll" });
        return loaded;
      } catch {
        return null;
      }
    },
  },
);

/** Reads `pids` directly from each 64-bit process PEB via FFI; returns null if FFI cannot run. */
export const readNativeWindowsProcessEnvironments = (
  loaded: typeof import("ffi-rs"),
  pids: ReadonlyArray<number>,
  variable: string,
): ReadonlyMap<number, WindowsProcessEnvironment> | null => {
  try {
    const { DataType, load } = loaded;
    const infoBuf = Buffer.alloc(PROCESS_BASIC_INFORMATION_BYTES);
    const retBuf = Buffer.alloc(4);
    const pebBuf = Buffer.alloc(8);
    const paramsBuf = Buffer.alloc(PROCESS_PARAMETERS_BYTES);
    const readOut = Buffer.alloc(8);
    const prefix = `${variable.toLowerCase()}=`;

    const readInto = (handle: bigint, address: bigint, target: Buffer): boolean => {
      if (address === 0n || target.length === 0) return false;
      readOut.fill(0);
      const ok = load({
        library: KERNEL32,
        funcName: "ReadProcessMemory",
        retType: DataType.I32,
        paramsType: [
          DataType.BigInt,
          DataType.BigInt,
          DataType.U8Array,
          DataType.BigInt,
          DataType.U8Array,
        ],
        paramsValue: [handle, address, target, BigInt(target.length), readOut],
      }) as number;
      return ok !== 0 && readOut.readBigUInt64LE(0) === BigInt(target.length);
    };

    const processes = new Map<number, WindowsProcessEnvironment>();
    for (const pid of pids) {
      if (!Number.isInteger(pid) || pid <= 0 || processes.has(pid)) continue;
      const handle = load({
        library: KERNEL32,
        funcName: "OpenProcess",
        retType: DataType.BigInt,
        paramsType: [DataType.U32, DataType.I32, DataType.U32],
        paramsValue: [PROCESS_QUERY_INFORMATION_VM_READ, 0, pid],
      }) as bigint;
      if (handle === 0n || handle === -1n || handle === 0xffffffffffffffffn) continue;
      try {
        const status = load({
          library: NTDLL,
          funcName: "NtQueryInformationProcess",
          retType: DataType.I32,
          paramsType: [
            DataType.BigInt,
            DataType.I32,
            DataType.U8Array,
            DataType.U32,
            DataType.U8Array,
          ],
          paramsValue: [handle, 0, infoBuf, PROCESS_BASIC_INFORMATION_BYTES, retBuf],
        }) as number;
        if (status !== 0) continue;
        const pebAddress = infoBuf.readBigUInt64LE(8);
        const parentPid = Number(infoBuf.readBigUInt64LE(40));
        if (!Number.isSafeInteger(parentPid) || parentPid < 0) continue;
        if (pebAddress === 0n || !readInto(handle, pebAddress + 0x20n, pebBuf)) continue;
        const paramsAddress = pebBuf.readBigUInt64LE(0);
        if (paramsAddress === 0n || !readInto(handle, paramsAddress, paramsBuf)) continue;
        const cmdLength = paramsBuf.readUInt16LE(0x70);
        const cmdAddress = paramsBuf.readBigUInt64LE(0x78);
        const envAddress = paramsBuf.readBigUInt64LE(0x80);
        const envSizeBig = paramsBuf.readBigInt64LE(0x3f0);
        if (envSizeBig <= 0n || envSizeBig > BigInt(MAX_ENV_BYTES)) continue;
        const cmdBuf = cmdLength === 0 ? Buffer.alloc(0) : Buffer.allocUnsafe(cmdLength);
        if (cmdLength > 0 && !readInto(handle, cmdAddress, cmdBuf)) continue;
        const envBuf = Buffer.allocUnsafe(Number(envSizeBig));
        if (!readInto(handle, envAddress, envBuf)) continue;
        let value: string | null = null;
        for (const entry of envBuf.toString("utf16le").split("\0")) {
          if (entry.length === 0) break;
          if (
            entry.length >= prefix.length &&
            entry.slice(0, prefix.length).toLowerCase() === prefix
          ) {
            value = entry.slice(prefix.length);
            break;
          }
        }
        processes.set(pid, { parentPid, value, commandLine: cmdBuf.toString("utf16le") });
      } finally {
        load({
          library: KERNEL32,
          funcName: "CloseHandle",
          retType: DataType.I32,
          paramsType: [DataType.BigInt],
          paramsValue: [handle],
        });
      }
    }
    return processes;
  } catch {
    return null;
  }
};
