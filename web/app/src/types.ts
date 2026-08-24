export type NarratorStatus = 'idle' | 'thinking' | 'narrating' | 'coding' | 'error' | 'connecting';

export interface WsMessage {
  type: string;
  content?: string;
  text?: string;
  audio?: string;
  code?: string;
  file?: string;
  language?: string;
  error?: string;
  data?: {
    status?: string;
    text?: string;
    audio?: string;
    content?: string;
    code?: string;
    language?: string;
    persona?: string;
    tone?: string;
    [key: string]: unknown;
  };
}
