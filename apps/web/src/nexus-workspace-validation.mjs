export function validateWorkspaceFiles(value) {
  if (!Array.isArray(value)) throw new Error("Workspace files must be an array.");
  if (value.length > 500) throw new Error("Workspace contains more than 500 files.");

  const seen = new Set();
  let totalBytes = 0;
  const files = value.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Workspace contains an invalid file entry.");
    }
    const path = typeof item.path === "string" ? item.path : "";
    const content = typeof item.content === "string" ? item.content : null;
    const segments = path.split("/");
    if (!path || path.length > 240 || segments.length > 8 ||
      segments.some(part => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(part)) ||
      path.startsWith("/") || path.includes("..")) {
      throw new Error("Workspace contains an unsafe file path.");
    }
    if (seen.has(path)) throw new Error("Workspace contains duplicate file paths.");
    for (const existing of seen) {
      if (existing.startsWith(path + "/") || path.startsWith(existing + "/")) {
        throw new Error("Workspace contains file and folder path collisions.");
      }
    }
    if (content === null || content.length > 250000) {
      throw new Error("A workspace file is too large or has invalid content.");
    }
    seen.add(path);
    totalBytes += new TextEncoder().encode(content).byteLength;
    const updatedAt = typeof item.updatedAt === "number" &&
      Number.isFinite(item.updatedAt) && item.updatedAt >= 0
      ? item.updatedAt
      : Date.now();
    return { path, content, updatedAt };
  });

  if (totalBytes > 5_000_000) throw new Error("Workspace content cannot exceed the 5 MB limit.");
  return files;
}

export function validateBackup(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Backup must be a NEXUS workspace JSON object.");
  }
  if (value.format !== "nexus-local-workspace-v1" || !Array.isArray(value.files)) {
    throw new Error("Unsupported backup format.");
  }
  return validateWorkspaceFiles(value.files);
}
