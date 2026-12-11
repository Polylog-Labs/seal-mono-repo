// Writes test-page.html: one file, nothing loaded from outside it.
import { readFileSync, writeFileSync } from "node:fs";
import { candidate, matrix } from "./candidates.ts";

const ids = [
  "today-pre-M",
  "xwing-pre-b32-L",
  "xwing-pre-b32-M",
  "xwing-pre-b64-L",
  "xwing-pre-b64-M",
  "mlkem1024-pre-b32-L",
  "mlkem1024-pre-b32-M",
];
const codes = ids.map((id) => {
  const entry = candidate(id);
  const { modules } = matrix(entry);
  const packed = new Uint8Array(Math.ceil(modules.data.length / 8));
  modules.data.forEach((dark, i) => {
    if (dark) packed[i >> 3] |= 128 >> (i & 7);
  });
  return {
    id,
    label: entry.label,
    characters: entry.text.length,
    modules: modules.size,
    bits: Buffer.from(packed).toString("base64"),
  };
});
const here = (name: string) => new URL(name, import.meta.url);
const page = readFileSync(here("test-page.template.html"), "utf8").replace(
  "/*CODES*/[]",
  () => JSON.stringify(codes, null, 1),
);
writeFileSync(here("test-page.html"), page);
