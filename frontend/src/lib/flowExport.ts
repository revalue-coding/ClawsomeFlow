import { api } from "@/lib/api";

/** Download the saved version of a Flow as `<name>.json` (portable export). */
export async function downloadFlowExport(id: string, name: string): Promise<void> {
  const exported = await api.exportFlow(id);
  const base = (name.trim() || id).replace(/[\\/:*?"<>|]+/g, "_");
  const blob = new Blob([JSON.stringify(exported, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${base}.json`;
  link.click();
  URL.revokeObjectURL(url);
}
