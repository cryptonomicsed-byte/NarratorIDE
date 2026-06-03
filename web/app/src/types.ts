export type NarratorStatus = 'idle' | 'thinking' | 'narrating' | 'coding' | 'error' | 'connecting';

export interface WsMessage {
  type: string;
  content?: string;
  data?: {
    status?: string;
    text?: string;
    audio?: string;
    content?: string;
    language?: string;
    persona?: string;
    tone?: string;
    [key: string]: unknown;
  };
}
