import { readFile } from "node:fs/promises";
import { join } from "node:path";

type Read = (path: string) => Promise<string>;

// Record only numbers. A cgroup name can include the operator's login or service.
export async function batchLimits(
  read: Read = (path) => readFile(path, "utf8"),
) {
  async function value(dir: string, name: string) {
    try {
      return (await read(join(dir, name))).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
  function amount(field: string) {
    const n = Number(field);
    if (!/^\d+$/.test(field) || !Number.isSafeInteger(n))
      throw new Error("Invalid cgroup limit");
    return n;
  }
  let high = Infinity;
  let max = Infinity;
  let cores = Infinity;
  try {
    const path = /^0::\/(.*)$/m.exec(await read("/proc/self/cgroup"))?.[1];
    if (path === undefined) return null;
    const parts = path ? path.split("/") : [];
    if (parts.some((part) => !part || part === "." || part === ".."))
      return null;
    const root = "/sys/fs/cgroup";
    // A different cgroup namespace may expose a different mount root.
    const members = await read(join(root, ...parts, "cgroup.procs"));
    if (!members.split("\n").includes(String(process.pid))) return null;
    do {
      const dir = join(root, ...parts);
      const soft = await value(dir, "memory.high");
      const hard = await value(dir, "memory.max");
      const cpu = await value(dir, "cpu.max");
      if (soft !== undefined && soft !== "max")
        high = Math.min(high, amount(soft));
      if (hard !== undefined && hard !== "max")
        max = Math.min(max, amount(hard));
      if (cpu !== undefined) {
        const [quota, period, extra] = cpu.split(/\s+/);
        const duration = amount(period);
        if (extra !== undefined || !duration) return null;
        if (quota !== "max") cores = Math.min(cores, amount(quota) / duration);
      }
    } while (parts.pop() !== undefined);
    return {
      memoryHighBytes: Number.isFinite(high) ? high : null,
      memoryMaxBytes: Number.isFinite(max) ? max : null,
      cpuQuotaCores: Number.isFinite(cores) ? cores : null,
    };
  } catch {
    // Preserve the host and process measurements on unsupported hosts.
    return null;
  }
}
