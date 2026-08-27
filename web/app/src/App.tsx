import { useEffect, useRef, useState, useCallback } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import Editor from '@monaco-editor/react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { Activity, Terminal as TerminalIcon, Cpu, Mic, Sparkles, Zap, RefreshCw, FolderOpen } from 'lucide-react';
import '@xterm/xterm/css/xterm.css';

// ═══════════════════════════════════════════════════════════════════
// HARDWARE & UNDER-THE-RADAR APIS
// ═══════════════════════════════════════════════════════════════════
function useDeviceFeatures() {
  const wakeLockRef = useRef<WakeLockSentinel | null>(null);

  const requestWakeLock = useCallback(async () => {
    if ('wakeLock' in navigator) {
      try {
        wakeLockRef.current = await (navigator as Navigator & { wakeLock: { request(t: string): Promise<WakeLockSentinel> } }).wakeLock.request('screen');
      } catch (_err) { /* Browser may block or not support */ }
    }
  }, []);

  const releaseWakeLock = useCallback(async () => {
    if (wakeLockRef.current) {
      await wakeLockRef.current.release();
      wakeLockRef.current = null;
    }
  }, []);

  const triggerHaptic = useCallback((pattern: number | number[] = 10) => {
    if ('vibrate' in navigator) navigator.vibrate(pattern);
  }, []);

  const openLocalDirectory = useCallback(async () => {
    if ('showDirectoryPicker' in window) {
      try {
        return await (window as Window & { showDirectoryPicker(): Promise<FileSystemDirectoryHandle> }).showDirectoryPicker();
      } catch (_err) {
        return null;
      }
    }
    return null;
  }, []);

  useEffect(() => {
    const handleVisibility = async () => {
      if (document.visibilityState === 'visible' && !wakeLockRef.current) {
        await requestWakeLock();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      releaseWakeLock();
    };
  }, [requestWakeLock, releaseWakeLock]);

  return { requestWakeLock, releaseWakeLock, triggerHaptic, openLocalDirectory };
}

// ═══════════════════════════════════════════════════════════════════
// VOICE INPUT — mic → Whisper (VPS) → pi
// ═══════════════════════════════════════════════════════════════════
function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

function useVoiceInput() {
  const [recording, setRecording] = useState(false);
  const [transcript, setTranscript] = useState('');
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const mediaRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);

  const startRecording = useCallback(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mr = new MediaRecorder(stream);
      chunksRef.current = [];
      mr.ondataavailable = (e) => { if (e.data.size > 0) chunksRef.current.push(e.data); };
      mr.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(chunksRef.current, { type: mr.mimeType || 'audio/webm' });
        try {
          const audio = await blobToBase64(blob);
          const res = await fetch('/api/voice/transcribe', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ audio, mimeType: blob.type, forwardToPi: true }),
          });
          const data = await res.json().catch(() => ({}));
          if (data.text) setTranscript(data.text);
          else setVoiceError(data.error || 'No transcript returned');
        } catch (err) {
          setVoiceError(String(err));
        }
      };
      mr.start();
      mediaRef.current = mr;
      setRecording(true);
      setVoiceError(null);
    } catch (err) {
      setVoiceError('Microphone denied: ' + String(err));
    }
  }, []);

  const stopRecording = useCallback(() => {
    if (mediaRef.current && mediaRef.current.state !== 'inactive') {
      mediaRef.current.stop();
    }
    setRecording(false);
  }, []);

  return { recording, transcript, voiceError, startRecording, stopRecording };
}

// ═══════════════════════════════════════════════════════════════════
// AUDIO QUEUE — Sequential Playback, Zero Overlap
// ═══════════════════════════════════════════════════════════════════
class AudioQueue {
  private queue: ArrayBuffer[] = [];
  private isPlaying = false;
  private ctx: AudioContext | null = null;

  init() {
    if (!this.ctx) {
      this.ctx = new AudioContext();
    }
    const resume = () => {
      if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume();
    };
    resume();
    // Browsers block audio until a user gesture; resume on the first interaction.
    window.addEventListener('pointerdown', resume, { once: true });
    window.addEventListener('keydown', resume, { once: true });
  }

  enqueue(base64Audio: string) {
    try {
      const binary = atob(base64Audio);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      this.queue.push(bytes.buffer);
      if (!this.isPlaying) this.processQueue();
    } catch (e) {
      console.error('Audio decode error:', e);
    }
  }

  private async processQueue() {
    if (this.queue.length === 0 || !this.ctx) {
      this.isPlaying = false;
      return;
    }
    this.isPlaying = true;
    const buffer = this.queue.shift()!;
    try {
      const audioBuffer = await this.ctx.decodeAudioData(buffer);
      const source = this.ctx.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(this.ctx.destination);
      await new Promise<void>(resolve => {
        source.onended = () => resolve();
        source.start(0);
      });
    } catch (e) {
      console.error('Audio playback error:', e);
    }
    this.processQueue();
  }

  clear() {
    this.queue = [];
  }

  get isActive() {
    return this.isPlaying || this.queue.length > 0;
  }
}

// ═══════════════════════════════════════════════════════════════════
// WEBSOCKET HOOK — Real Backend Connection
// ═══════════════════════════════════════════════════════════════════
type WorkItem = {
  id: number;
  kind: 'start' | 'end';
  toolName: string;
  detail: string;
  isError?: boolean;
};

function toText(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  try { return JSON.stringify(v); } catch { return String(v); }
}

interface WSState {
  status: 'disconnected' | 'connecting' | 'connected' | 'thinking' | 'coding' | 'narrating' | 'error';
  thinkingText: string;
  narrationText: string;
  codeText: string;
  workFeed: WorkItem[];
  error: string | null;
  connected: boolean;
}

function useNarratorWS() {
  const wsRef = useRef<WebSocket | null>(null);
  const audioQueueRef = useRef(new AudioQueue());
  const reconnectTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const [state, setState] = useState<WSState>({
    status: 'disconnected',
    thinkingText: '',
    narrationText: '',
    codeText: '',
    workFeed: [],
    error: null,
    connected: false,
  });

  const connect = useCallback(() => {
    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current);
      reconnectTimeoutRef.current = null;
    }
    setState(prev => ({ ...prev, status: 'connecting', error: null }));

    const wsUrl = `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/ws/narrate`;

    try {
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        setState(prev => ({ ...prev, status: 'connected', connected: true, error: null }));
        audioQueueRef.current.init();
        // Clear old ping timer before starting a new one
        if (pingTimerRef.current) clearInterval(pingTimerRef.current);
        pingTimerRef.current = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ping' }));
        }, 15_000);
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data as string);
          setState(prev => {
            switch (msg.type) {
              case 'pong':
                return prev;
              case 'state':
              case 'status':
                return {
                  ...prev,
                  status: msg.data?.status === 'thinking' ? 'thinking' :
                          msg.data?.status === 'coding'   ? 'coding'   :
                          'connected',
                };

              // ── Raw reasoning stream (vibe coder + pi thinking feed) ──
              case 'thinking':
              case 'thinking-chunk':
                return {
                  ...prev,
                  thinkingText: prev.thinkingText + (msg.data?.content ?? msg.content ?? msg.text ?? ''),
                  status: 'thinking',
                };

              // ── Live work feed (pi's actual tool activity) ──
              case 'work-start': {
                const d = msg.data ?? {};
                return {
                  ...prev,
                  workFeed: [...prev.workFeed.slice(-40), {
                    id: Date.now() + Math.random(),
                    kind: 'start',
                    toolName: d.toolName || 'tool',
                    detail: toText(d.args).slice(0, 140),
                  }],
                };
              }
              case 'work-end': {
                const d = msg.data ?? {};
                return {
                  ...prev,
                  workFeed: [...prev.workFeed.slice(-40), {
                    id: Date.now() + Math.random(),
                    kind: 'end',
                    toolName: d.toolName || 'tool',
                    detail: toText(d.result).slice(0, 140),
                    isError: !!d.isError,
                  }],
                };
              }

              // ── Persona-voiced narration (vibe + narrator + pi bridge) ──
              case 'narration':
              case 'agent-message':
              case 'thinking-narration':
              case 'output-narration':
                if (msg.data?.audio) audioQueueRef.current.enqueue(msg.data.audio);
                if (msg.audio) audioQueueRef.current.enqueue(msg.audio);
                return {
                  ...prev,
                  narrationText: (prev.narrationText + (msg.data?.text ?? msg.text ?? '') + '\n\n').slice(-10_000),
                  status: 'narrating',
                };

              case 'action-narration':
                return {
                  ...prev,
                  narrationText: (prev.narrationText + (msg.data?.text ?? msg.text ?? '') + '\n\n').slice(-10_000),
                  status: 'narrating',
                };

              case 'narration-token':
                return {
                  ...prev,
                  narrationText: (prev.narrationText + (msg.content ?? '')).slice(-10_000),
                  status: 'narrating',
                };

              case 'narration_audio':
                if (typeof msg.data === 'string') audioQueueRef.current.enqueue(msg.data);
                return prev;

              // ── Code stream (vibe coder emits top-level `content`) ──
              case 'code':
                return {
                  ...prev,
                  codeText: prev.codeText + (msg.data?.content ?? msg.content ?? msg.text ?? ''),
                  status: 'coding',
                };

              case 'file-complete':
                return {
                  ...prev,
                  codeText: msg.code ?? msg.data?.code ?? prev.codeText,
                  status: 'coding',
                };

              // ── Session lifecycle ──
              case 'thinking-session-start':
                return {
                  ...prev,
                  thinkingText: '',
                  narrationText: '',
                  codeText: '',
                  status: 'thinking',
                };

              case 'thinking-session-complete':
              case 'vibe-complete':
                return {
                  ...prev,
                  status: prev.connected ? 'connected' : 'disconnected',
                  thinkingText: '',
                };

              case 'done':
              case 'complete':
                return {
                  ...prev,
                  status: prev.connected ? 'connected' : 'disconnected',
                  thinkingText: '',
                  narrationText: '',
                };

              case 'error':
                return { ...prev, error: msg.error ?? msg.content ?? 'Unknown error', status: 'error' };
              default:
                return prev;
            }
          });
        } catch (_err) {
          // Ignore malformed frames
        }
      };

      ws.onclose = () => {
        if (pingTimerRef.current) clearInterval(pingTimerRef.current);
        setState(prev => ({ ...prev, status: 'disconnected', connected: false }));
        reconnectTimeoutRef.current = setTimeout(connect, 2000);
      };

      ws.onerror = () => {
        setState(prev => ({ ...prev, status: 'error', error: 'Connection failed' }));
        ws.close();
      };
    } catch (_err) {
      setState(prev => ({ ...prev, status: 'error', error: 'Failed to create connection' }));
      reconnectTimeoutRef.current = setTimeout(connect, 2000);
    }
  }, []);

  useEffect(() => {
    connect();
    return () => {
      if (reconnectTimeoutRef.current) clearTimeout(reconnectTimeoutRef.current);
      if (pingTimerRef.current) clearInterval(pingTimerRef.current);
      wsRef.current?.close();
    };
  }, [connect]);

  const sendMessage = useCallback((payload: object) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(payload));
    }
  }, []);

  const triggerNarration = useCallback((prompt: string, _persona?: string, _tone?: string) => {
    // Route through the running pi instance instead of the local vibe coder.
    fetch('/api/pi/prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: prompt }),
    }).catch(() => {});
  }, []);

  const clearSession = useCallback(() => {
    audioQueueRef.current.clear();
    setState(prev => ({
      ...prev,
      thinkingText: '',
      narrationText: '',
      codeText: '',
      workFeed: [],
      status: prev.connected ? 'connected' : 'disconnected',
      error: null,
    }));
  }, []);

  return { state, sendMessage, triggerNarration, clearSession };
}

// ═══════════════════════════════════════════════════════════════════
// TERMINAL COMPONENT — Docker Sandbox Ready
// ═══════════════════════════════════════════════════════════════════
function TerminalPanel() {
  const termRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!termRef.current) return;
    const term = new Terminal({
      theme: {
        background: '#00000000',
        foreground: '#3fb950',
        cursor: '#3fb950',
        selectionBackground: '#264f78',
        black: '#0c0c0c',
        red: '#c50f1f',
        green: '#13a10e',
        yellow: '#c19c00',
        blue: '#0037da',
        magenta: '#881798',
        cyan: '#3a96dd',
        white: '#cccccc',
      },
      fontSize: 13,
      fontFamily: '"JetBrains Mono", "Cascadia Code", "Fira Code", monospace',
      cursorBlink: true,
      cursorStyle: 'bar',
      scrollback: 5000,
      allowTransparency: true,
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(termRef.current);
    fitAddon.fit();

    term.writeln('\x1b[1;32m➜\x1b[0m  NarratorIDE Sandbox Terminal');
    term.writeln('\x1b[90m  Isolated via Docker tmpfs. Network: None.\x1b[0m');
    term.writeln('');
    term.write('\x1b[1;32m➜\x1b[0m ');

    // Wire up to /ws/terminal
    const wsUrl = `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/ws/terminal`;
    let ws: WebSocket | null = null;
    let destroyed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connectWS = () => {
      if (destroyed) return;
      try {
        ws = new WebSocket(wsUrl);
        ws.onopen = () => {
          ws!.send(JSON.stringify({ type: 'terminal-resize', cols: term.cols, rows: term.rows }));
        };
        ws.onmessage = (ev) => {
          try {
            const msg = JSON.parse(ev.data as string);
            if (msg.type === 'terminal-output' || msg.type === 'output') term.write(msg.data ?? '');
          } catch {
            term.write(ev.data as string);
          }
        };
        ws.onclose = () => {
          if (!destroyed) reconnectTimer = setTimeout(connectWS, 2000);
        };
        ws.onerror = () => ws?.close();
      } catch { /* ignore */ }
    };

    connectWS();

    const dataDispose = term.onData((data) => {
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'terminal-input', data }));
      }
    });

    const resizeObserver = new ResizeObserver(() => {
      try {
        fitAddon.fit();
        if (ws?.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'terminal-resize', cols: term.cols, rows: term.rows }));
        }
      } catch { /* ignore */ }
    });
    resizeObserver.observe(termRef.current);

    return () => {
      destroyed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      dataDispose.dispose();
      resizeObserver.disconnect();
      ws?.close();
      term.dispose();
    };
  }, []);

  return (
    <motion.div layout className="flex flex-col h-full rounded-2xl overflow-hidden border border-white/5 bg-black/40 backdrop-blur-md">
      <div className="flex items-center gap-2 px-4 py-2.5 bg-white/5 border-b border-white/5">
        <TerminalIcon className="w-3.5 h-3.5 text-[#3fb950]" />
        <span className="text-[11px] font-semibold text-gray-400 uppercase tracking-wider">Sandboxed Terminal</span>
      </div>
      <div ref={termRef} className="flex-1 p-2" />
    </motion.div>
  );
}

// ═══════════════════════════════════════════════════════════════════
// STATUS BADGE — Kinetic Typography
// ═══════════════════════════════════════════════════════════════════
function StatusBadge({ status }: { status: WSState['status'] }) {
  const config: Record<WSState['status'], { color: string; label: string; animate: boolean }> = {
    disconnected: { color: '#8b949e', label: 'Disconnected', animate: false },
    connecting:   { color: '#d29922', label: 'Connecting',   animate: true  },
    connected:    { color: '#3fb950', label: 'System Ready', animate: false },
    thinking:     { color: '#58a6ff', label: 'Analyzing',    animate: true  },
    coding:       { color: '#a371f7', label: 'Forging Code', animate: true  },
    narrating:    { color: '#f0883e', label: 'Synthesizing', animate: true  },
    error:        { color: '#f85149', label: 'Error',        animate: false },
  };
  const cfg = config[status];

  return (
    <motion.div layout className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-white/5 border border-white/10">
      <motion.div
        animate={cfg.animate ? { scale: [1, 1.2, 1], opacity: [1, 0.7, 1] } : {}}
        transition={{ duration: 1.5, repeat: Infinity }}
        className="w-2 h-2 rounded-full"
        style={{ backgroundColor: cfg.color }}
      />
      <span className="text-xs font-medium font-mono" style={{ color: cfg.color }}>
        {cfg.label}
      </span>
    </motion.div>
  );
}

// ═══════════════════════════════════════════════════════════════════
// MAIN APP — Fully Wired, Glassmorphic, Production-Ready
// ═══════════════════════════════════════════════════════════════════
const PERSONAS = [
  { id: 'rust',       name: 'Rust',       icon: '🦀', color: '#dea584' },
  { id: 'go',         name: 'Go',         icon: '🐹', color: '#00add8' },
  { id: 'python',     name: 'Python',     icon: '🐍', color: '#3776ab' },
  { id: 'javascript', name: 'JavaScript', icon: '⚡', color: '#f7df1e' },
  { id: 'typescript', name: 'TypeScript', icon: '🔷', color: '#3178c6' },
  { id: 'c',          name: 'C',          icon: '🔧', color: '#555555' },
  { id: 'java',       name: 'Java',       icon: '☕', color: '#b07219' },
  { id: 'lisp',       name: 'Lisp',       icon: 'λ',  color: '#3fb68b' },
];

export default function App() {
  const { state, triggerNarration, clearSession } = useNarratorWS();
  const { requestWakeLock, triggerHaptic, openLocalDirectory } = useDeviceFeatures();
  const { recording, transcript, voiceError, startRecording, stopRecording } = useVoiceInput();
  const [prompt, setPrompt] = useState('');
  const [selectedPersona, setSelectedPersona] = useState('rust');
  const narrationEndRef = useRef<HTMLDivElement>(null);

  // Suppress unused import lint warning — Activity is kept for future use
  void Activity;

  useEffect(() => {
    narrationEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [state.narrationText]);

  const handleGenerate = () => {
    if (!prompt.trim() || !state.connected) return;
    requestWakeLock();
    triggerHaptic([10, 50, 10]);
    clearSession();
    triggerNarration(prompt, selectedPersona);
  };

  const isGenerating = state.status === 'thinking' || state.status === 'coding';

  return (
    <motion.div layout className="flex flex-col h-screen bg-[#050505] text-[#e2e8f0] font-sans overflow-hidden selection:bg-blue-500/30">

      {/* ═══ HEADER ═══ */}
      <motion.header layout className="flex items-center justify-between px-5 py-3 bg-white/5 backdrop-blur-xl border-b border-white/10 shrink-0 z-50">
        <div className="flex items-center gap-3">
          <div className="relative p-2 rounded-lg bg-white/5 border border-white/10">
            <Cpu className="w-5 h-5 text-blue-400" />
            <AnimatePresence>
              {state.connected && (
                <motion.div
                  initial={{ scale: 0 }}
                  animate={{ scale: 1 }}
                  exit={{ scale: 0 }}
                  className="absolute -top-1 -right-1 w-2.5 h-2.5 bg-green-400 rounded-full border-2 border-[#050505]"
                />
              )}
            </AnimatePresence>
          </div>
          <div>
            <h1 className="font-bold text-sm tracking-tight text-white">NarratorIDE</h1>
            <span className="text-[10px] text-gray-500 font-mono">v2.0 · Dual-Stream Engine</span>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <StatusBadge status={state.status} />
          {state.error && (
            <span className="text-xs text-[#f85149]">{state.error}</span>
          )}
          <button
            onClick={openLocalDirectory}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-gray-400 hover:text-white transition-all"
          >
            <FolderOpen className="w-3.5 h-3.5" /> Open Local
          </button>
          <button
            onClick={clearSession}
            disabled={!state.connected}
            className="p-2 rounded-lg hover:bg-white/10 text-gray-400 hover:text-white transition-colors disabled:opacity-30"
            title="Clear session"
          >
            <RefreshCw className="w-4 h-4" />
          </button>
        </div>
      </motion.header>

      {/* ═══ PROMPT BAR ═══ */}
      <motion.div layout className="flex items-center gap-3 px-5 py-4 bg-[#0a0a0a] border-b border-white/5 shrink-0">
        <input
          type="text"
          value={prompt}
          onChange={e => setPrompt(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && handleGenerate()}
          placeholder="Ask pi anything — it will narrate as it works…"
          className="flex-1 px-4 py-2.5 text-sm bg-white/5 border border-white/10 rounded-xl text-white placeholder-gray-500 focus:outline-none focus:border-blue-500/50 focus:ring-2 focus:ring-blue-500/20 transition-all"
        />
        <select
          value={selectedPersona}
          onChange={e => setSelectedPersona(e.target.value)}
          className="px-4 py-2.5 text-sm bg-white/5 border border-white/10 rounded-xl text-white focus:outline-none focus:border-blue-500/50 cursor-pointer"
        >
          {PERSONAS.map(p => (
            <option key={p.id} value={p.id} className="bg-[#161b22]">
              {p.icon} {p.name}
            </option>
          ))}
        </select>
        <motion.button
          whileHover={{ scale: 1.02 }}
          whileTap={{ scale: 0.98 }}
          onClick={handleGenerate}
          disabled={!prompt.trim() || !state.connected || isGenerating}
          className="flex items-center gap-2 px-5 py-2.5 text-sm font-semibold rounded-xl bg-gradient-to-r from-blue-600 to-purple-600 text-white shadow-lg shadow-blue-500/20 disabled:opacity-50 disabled:cursor-not-allowed transition-all"
        >
          <Sparkles className="w-4 h-4" />
          {state.status === 'thinking' ? 'Thinking…' : state.status === 'coding' ? 'Working…' : 'Ask pi'}
        </motion.button>
        <motion.button
          whileHover={{ scale: 1.03 }}
          whileTap={{ scale: 0.97 }}
          onClick={recording ? stopRecording : startRecording}
          title={recording ? 'Stop and transcribe' : 'Talk to pi (voice input)'}
          className={`flex items-center gap-2 p-2.5 rounded-xl border transition-all ${
            recording
              ? 'bg-red-500/20 border-red-500/50 text-red-400 animate-pulse'
              : 'bg-white/5 border-white/10 text-gray-400 hover:text-white hover:border-white/20'
          }`}
        >
          <Mic className="w-4 h-4" />
        </motion.button>
      </motion.div>

      {transcript && (
        <div className="px-5 pb-2 text-xs text-gray-300">
          <span className="text-gray-500">🎙️ You said: </span>
          <span className="text-gray-200">{transcript}</span>
        </div>
      )}
      {voiceError && (
        <div className="px-5 pb-2 text-xs text-red-400">🎙️ {voiceError}</div>
      )}

      {/* ═══ MAIN WORKSPACE: Bento Grid ═══ */}
      <div className="flex flex-1 overflow-hidden p-4 gap-4">

        {/* LEFT: Editor + Thinking overlay */}
        <motion.div layout className="flex flex-col flex-1 min-w-0 rounded-2xl border border-white/10 bg-white/5 backdrop-blur-sm overflow-hidden relative">

          <AnimatePresence>
            {state.thinkingText && (
              <motion.div
                initial={{ opacity: 0, y: -20 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -20 }}
                className="absolute top-4 left-4 right-4 z-10 p-4 rounded-xl bg-black/60 backdrop-blur-xl border border-blue-500/20 shadow-2xl"
              >
                <div className="flex items-center gap-2 mb-2">
                  <Zap className="w-3.5 h-3.5 text-blue-400 animate-pulse" />
                  <span className="text-[10px] font-bold text-blue-400 uppercase tracking-widest">
                    Internal Reasoning
                  </span>
                </div>
                <p className="text-xs text-gray-300 leading-relaxed font-mono max-h-32 overflow-y-auto custom-scrollbar">
                  {state.thinkingText}
                  <span className="animate-pulse">▌</span>
                </p>
              </motion.div>
            )}
          </AnimatePresence>

          <Editor
            height="100%"
            defaultLanguage={selectedPersona === 'lisp' ? 'scheme' : selectedPersona}
            theme="vs-dark"
            value={state.codeText || '// Describe what you want to build above and click Generate\n'}
            options={{
              minimap: { enabled: false },
              fontSize: 14,
              fontFamily: '"JetBrains Mono", monospace',
              fontLigatures: true,
              lineNumbers: 'on',
              scrollBeyondLastLine: false,
              readOnly: state.status === 'coding',
              automaticLayout: true,
              padding: { top: state.thinkingText ? 160 : 16 },
              renderLineHighlight: 'all',
              matchBrackets: 'always',
              smoothScrolling: true,
              cursorBlinking: 'smooth',
            }}
          />
        </motion.div>

        {/* RIGHT: Narration + Terminal */}
        <motion.div layout className="flex flex-col w-[400px] shrink-0 gap-4">

          {/* Live Activity Feed */}
          <motion.div layout className="flex flex-col max-h-[180px] shrink-0 rounded-2xl border border-white/10 bg-white/5 backdrop-blur-sm overflow-hidden">
            <div className="flex items-center gap-2 px-4 py-2 bg-white/5 border-b border-white/10">
              <Activity className="w-4 h-4 text-green-400" />
              <span className="text-[11px] font-bold text-gray-400 uppercase tracking-wider">Live Activity</span>
            </div>
            <div className="flex-1 overflow-y-auto px-3 py-2 font-mono text-[11px] leading-relaxed custom-scrollbar">
              {state.workFeed.length === 0 ? (
                <p className="text-gray-600 italic">pi's tool activity will appear here…</p>
              ) : (
                <div className="space-y-1">
                  {state.workFeed.map(item => (
                    <div key={item.id} className="flex gap-2 items-start">
                      <span className={item.kind === 'start' ? 'text-green-400' : item.isError ? 'text-red-400' : 'text-blue-400'}>
                        {item.kind === 'start' ? '▶' : item.isError ? '✖' : '✓'}
                      </span>
                      <span className="text-gray-300 break-all">
                        <span className="text-gray-100 font-semibold">{item.toolName}</span>
                        <span className="text-gray-500"> {item.detail}</span>
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </motion.div>

          {/* Narration Panel */}
          <motion.div layout className="flex flex-col flex-1 rounded-2xl border border-white/10 bg-white/5 backdrop-blur-sm overflow-hidden">
            <div className="flex items-center gap-2 px-4 py-3 bg-white/5 border-b border-white/10">
              <Mic className="w-4 h-4 text-orange-400" />
              <span className="text-[11px] font-bold text-gray-400 uppercase tracking-wider">
                Live Narration
              </span>
              {state.status === 'narrating' && (
                <div className="flex gap-1 ml-auto items-end h-4">
                  {[1, 2, 3, 4].map(i => (
                    <motion.div
                      key={i}
                      animate={{ height: [4, 16, 8, 20, 4] }}
                      transition={{ repeat: Infinity, duration: 0.8, delay: i * 0.1 }}
                      className="w-1 bg-orange-400 rounded-full"
                    />
                  ))}
                </div>
              )}
            </div>
            <div className="flex-1 overflow-y-auto p-4 font-mono text-sm leading-relaxed text-gray-300 custom-scrollbar">
              {state.narrationText ? (
                <div className="space-y-3">
                  {state.narrationText.split('\n').filter(Boolean).map((paragraph, i) => (
                    <motion.p
                      key={i}
                      initial={{ opacity: 0, x: -10 }}
                      animate={{ opacity: 1, x: 0 }}
                      transition={{ delay: Math.min(i * 0.05, 0.3) }}
                      className="text-gray-200"
                    >
                      {paragraph}
                    </motion.p>
                  ))}
                  <div ref={narrationEndRef} />
                </div>
              ) : (
                <p className="text-gray-600 italic text-sm">
                  Narration will stream here in real-time as the AI codes…
                </p>
              )}
            </div>
          </motion.div>

          {/* Terminal Panel */}
          <div className="h-[250px] shrink-0">
            <TerminalPanel />
          </div>
        </motion.div>
      </div>
    </motion.div>
  );
}
