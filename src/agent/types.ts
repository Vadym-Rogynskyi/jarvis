import type { CalcLine } from "@/features/workflows";
import type { WatchPreview } from "@/features/watches";

export interface Citation {
  id: string;
  kind: "web" | "passage" | "event" | "task" | "listing" | "memory" | "email" | "briefing" | "bill";
  scope: "workspace" | "public";
  label: string;
  ref: string; // id used by the source drawer
  excerpt?: string;
  url?: string;
  publisher?: string | null;
  publishedAt?: string | null;
  retrievedAt?: string;
  fictional?: boolean;
}

export interface AnswerItem {
  label: string;
  kind: string;
  ref: string;
  detail?: string;
}

export interface AnswerPayload {
  text: string;
  short?: string;
  numbers?: CalcLine[];
  table?: { columns: string[]; rows: string[][]; caption?: string };
  items?: AnswerItem[];
  itemsLabel?: string;
  citations: Citation[];
  claims?: { text: string; citationIds: string[] }[];
  unanswered?: string[];
  proposals?: string[];
  draftId?: string;
  reportId?: string;
  reportRevisionId?: string;
  watchPreview?: WatchPreview;
  memoriesUsed?: { id: string; topic: string; value: string; source: string; created_at: string }[];
  memorySaved?: { id: string; topic: string; value: string; source: string; created_at: string; previous?: string | null; scope?: string | null; expires_at?: string | null };
  taskSuggestion?: { title: string; dueAt?: string | null; durationMinutes?: number | null; sourceKind?: string; sourceRef?: string; notes?: string }[];
  clarify?: { question: string; options: string[] };
  progress: string[];
  engine: "scripted" | "anthropic" | "local";
  intent?: string;
  notice?: string;
  warnings?: string[];
  briefingId?: string;
}
