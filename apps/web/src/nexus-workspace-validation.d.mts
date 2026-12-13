export type NexusWorkspaceFile = {
  path: string;
  content: string;
  updatedAt: number;
};

export declare function validateWorkspaceFiles(value: unknown): NexusWorkspaceFile[];
export declare function validateBackup(value: unknown): NexusWorkspaceFile[];
