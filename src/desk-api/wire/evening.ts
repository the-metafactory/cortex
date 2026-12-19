export interface EveningReview {
  day: string;
  version: string;
  intentions: null | {
    taskId: string;
    title: string | null;
    status: "handled" | "skipped" | "missed" | "outstanding" | "unknown";
    carried: boolean;
  }[];
  carryOver: { taskId: string; title: string }[];
  weekly: {
    from: string;
    through: string;
    daysObserved: number;
    helped: number | null;
    missed: number | null;
    unknown: number | null;
    upkeepMinutes: number | null;
  };
}

export interface EveningRequest {
  taskId: string;
  version: string;
  confirmed: true;
}

export interface EveningReceipt {
  taskId: string;
  day: string;
  forDay: string;
  requestId: string;
}
