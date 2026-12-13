export type BrowserCheckpointMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

export type BrowserCheckpoint = {
  taskId: string;
  messages: BrowserCheckpointMessage[];
  browserSteps: number;
  url: string;
  savedAt: number;
};

export function validBrowserCheckpoint(value: unknown): value is BrowserCheckpoint;
export function loadBrowserCheckpoint(taskId: string): Promise<BrowserCheckpoint | null>;
export function saveBrowserCheckpoint(checkpoint: BrowserCheckpoint): Promise<void>;
export function deleteBrowserCheckpoint(taskId: string): Promise<void>;
