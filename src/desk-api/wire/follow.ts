export interface FollowRequest {
  conversationId: string;
  checkAt: number;
  version?: string;
}

export interface FollowPreview {
  version: string;
  title: string;
  dueDate?: string;
  checkAt: number;
  timeZone: string;
  destination: "inbox";
  authority: "my-day";
  existing: boolean;
}

export interface FollowReceipt {
  requestId: string;
  conversationId: string;
  taskId?: string;
  checkAt: number;
  status: "created" | "existing" | "pending" | "unknown";
  verifiedAt?: number;
  due: boolean;
}
