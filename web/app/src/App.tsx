import { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import Editor, { type OnMount } from '@monaco-editor/react';
import {
  Activity, ChevronRight, Code2, Command, Cpu, Maximize2,
  Mic, MicOff, RefreshCw, Sparkles, Terminal,
  Volume2, VolumeX, Zap,
} from 'lucide-react';
import { clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';
import { TerminalPanel } from './components/TerminalPanel';
import { StatusBadge } from './components/StatusBadge';
import type { NarratorStatus, WsMessage } from './types';

// ─── Utilities ────────────────────────────────────────────────────────────────

function cn(...inputs: Parameters<typeof clsx>) {
  return twMerge(clsx(inputs));
}

// ─── Audio Queue (Web Audio API) ─────────────────────────────────────────────

class AudioQueue {
  private ctx: AudioContext | null = null;
  private chain: Promise<void> = Promise.resolve();
  private gainNode: GainNode | null = null;
  volume = 1.0;

  private getCtx(): AudioContext {
    if (!this.ctx || this.ctx.state === 'closed') {
      this.ctx = new AudioContext();
      this.gainNode = this.ctx.createGain();
      this.gainNode.connect(this.ctx.destination);
    }
    return this.ctx;
  }

  enqueue(base64: string) {
    this.chain = this.chain.then(() => this._play(base64)).catch(() => {});
  }

  private async _play(base64: string): Promise<void> {
    try {
      const ctx = this.getCtx();
      if (ctx.state === 'suspended') await ctx.resume();

      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

      const buffer = await ctx.decodeAudioData(bytes.buffer);
      return new Promise<void>((resolve) => {
        const src = ctx.createBufferSource();
        src.buffer = buffer;
        src.connect(this.gainNode ?? ctx.destination);
        src.onended = () => resolve();
        src.start();
      });
    } catch {
      // Swallow decode errors — bad chunk doesn't halt queue
    }
  }

  setVolume(v: number) {
    this.volume = Math.max(0, Math.min(1, v));
    if (this.gainNode) this.gainNode.gain.value = this.volume;
  }

  stop() {
    this.chain = Promise.resolve();
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
      this.gainNode = null;
    }
  }
}

// ─── Device Features Hook ─────────────────────────────────────────────────────

function useDeviceFeatures() {
  const wakeLock = useRef<WakeLockSentinel | null>(null);

  const requestWakeLock = useCallback(async () => {
    try {
      if ('wakeLock' in navigator) {
        wakeLock.current = await (navigator as Navigator & { wakeLock: { request(t: string): Promise<WakeLockSentinel> } }).wakeLock.request('screen');
      }
    } catch { /* ignore */ }
  }, []);

  const releaseWakeLock = useCallback(async () => {
    if (wakeLock.current) {
      await wakeLock.current.release().catch(() => {});
      wakeLock.current = null;
    }
  }, []);

  const triggerHaptic = useCallback((pattern: number | number[] = 50) => {
    if ('vibrate' in navigator) navigator.vibrate(pattern);
  }, []);

  const openLocalDirectory = useCallback(async (): Promise<FileSystemDirectoryHandle | null> => {
    try {
      if ('showDirectoryPicker' in window) {
        return await (window as Window & { showDirectoryPicker(): Promise<FileSystemDirectoryHandle> }).showDirectoryPicker();
      }
    } catch { /* user cancelled or API unavailable */ }
    return null;
  }, []);

  return { requestWakeLock, releaseWakeLock, triggerHaptic, openLocalDirectory };
}

// ─── NarratorWS Hook ──────────────────────────────────────────────────────────

interface NarratorState {
  status: NarratorStatus;
  thinking: string;
  narrationText: string;
  currentCode: string;
  currentLanguage: string;
  persona: string;
  tone: string;
  connected: boolean;
  reconnecting: boolean;
  tokens: string[];
  latency: number | null;
}

function useNarratorWS(audioQueue: AudioQueue) {
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pingTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastPingSent = useRef<number | null>(null);

  const [state, setState] = useState<NarratorState>({
    status: 'idle',
    thinking: '',
    narrationText: '',
    currentCode: '',
    currentLanguage: 'javascript',
    persona: 'default',
    tone: 'casual',
    connected: false,
    reconnecting: false,
    tokens: [],
    latency: null,
  });

  const sendRef = useRef<(msg: object) => void>(() => {});

  const connect = useCallback(() => {
    const wsUrl = `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/ws/narrate`;

    try {
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        setState(s => ({ ...s, connected: true, reconnecting: false }));
        // Clear any previous interval before creating a new one to prevent accumulation
        if (pingTimer.current) clearInterval(pingTimer.current);
        pingTimer.current = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            lastPingSent.current = Date.now();
            ws.send(JSON.stringify({ type: 'ping' }));
          }
        }, 15_000);
      };

      ws.onmessage = (ev) => {
        let msg: WsMessage;
        try { msg = JSON.parse(ev.data as string); }
        catch { return; }
        handleMessage(msg);
      };

      ws.onclose = () => {
        setState(s => ({ ...s, connected: false, status: 'idle' }));
        if (pingTimer.current) clearInterval(pingTimer.current);
        reconnectTimer.current = setTimeout(connect, 2000);
        setState(s => ({ ...s, reconnecting: true }));
      };

      ws.onerror = () => ws.close();

      sendRef.current = (msg: object) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
      };
    } catch { /* ignore */ }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const handleMessage = (msg: WsMessage) => {
    switch (msg.type) {
      case 'pong':
        if (lastPingSent.current) {
          setState(s => ({ ...s, latency: Date.now() - lastPingSent.current! }));
          lastPingSent.current = null;
        }
        break;

      case 'state':
      case 'status':
        setState(s => ({
          ...s,
          status: (msg.data?.status as NarratorStatus) ?? s.status,
          persona: msg.data?.persona ?? s.persona,
          tone: msg.data?.tone ?? s.tone,
          currentLanguage: msg.data?.language ?? s.currentLanguage,
        }));
        break;

      case 'thinking':
        setState(s => ({
          ...s,
          status: 'thinking',
          thinking: s.thinking + (msg.data?.content ?? msg.content ?? ''),
        }));
        break;

      case 'narration-token':
        setState(s => ({
          ...s,
          status: 'narrating',
          tokens: [...s.tokens.slice(-200), msg.content ?? ''],
          // Cap narrationText at ~10 KB to prevent unbounded growth in long sessions
          narrationText: (s.narrationText + (msg.content ?? '')).slice(-10_000),
        }));
        break;

      case 'narration':
        setState(s => ({
          ...s,
          status: 'narrating',
          narrationText: msg.data?.text ?? s.narrationText,
          persona: msg.data?.persona ?? s.persona,
          tone: msg.data?.tone ?? s.tone,
        }));
        if (msg.data?.audio) audioQueue.enqueue(msg.data.audio);
        break;

      case 'narration_audio':
        if (typeof msg.data === 'string') audioQueue.enqueue(msg.data);
        break;

      case 'code':
        setState(s => ({
          ...s,
          currentCode: (typeof msg.data?.content === 'string' ? msg.data.content : s.currentCode),
          currentLanguage: msg.data?.language ?? s.currentLanguage,
          status: 'coding',
        }));
        break;

      case 'done':
      case 'complete':
        setState(s => ({ ...s, status: 'idle', thinking: '', tokens: [], narrationText: '' }));
        break;

      case 'error':
        setState(s => ({ ...s, status: 'error' }));
        break;
    }
  };

  useEffect(() => {
    connect();
    return () => {
      if (reconnectTimer.current) clearTimeout(reconnectTimer.current);
      if (pingTimer.current) clearInterval(pingTimer.current);
      wsRef.current?.close();
    };
  }, [connect]);

  const sendCodeChange = useCallback((code: string, language: string, previousCode: string) => {
    sendRef.current({
      type: 'code-change',
      code,
      language,
      previousCode,
      filename: `untitled.${language === 'javascript' ? 'js' : language}`,
    });
  }, []);

  const sendPrompt = useCallback((prompt: string) => {
    sendRef.current({ type: 'vibe', prompt });
    setState(s => ({ ...s, status: 'thinking', thinking: '', narrationText: '', tokens: [] }));
  }, []);

  return { state, sendCodeChange, sendPrompt };
}

// ─── Main App ─────────────────────────────────────────────────────────────────

const INITIAL_CODE = `// Welcome to NarratorIDE
// Start coding and AI will narrate your changes in real-time.

function fibonacci(n) {
  if (n <= 1) return n;
  return fibonacci(n - 1) + fibonacci(n - 2);
}

// Generate the sequence
const seq = Array.from({ length: 10 }, (_, i) => fibonacci(i));
console.log('Fibonacci:', seq);
`;

export default function App() {
  const audioQueue = useRef(new AudioQueue()).current;
  const { state, sendCodeChange, sendPrompt } = useNarratorWS(audioQueue);
  const { requestWakeLock, releaseWakeLock, triggerHaptic } = useDeviceFeatures();

  const [muted, setMuted] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [editorCode, setEditorCode] = useState(INITIAL_CODE);
  const [editorLanguage, setEditorLanguage] = useState('javascript');
  const [activePanel, setActivePanel] = useState<'narration' | 'terminal'>('narration');
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);

  const prevCodeRef = useRef(INITIAL_CODE);
  const changeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const narrationScrollRef = useRef<HTMLDivElement>(null);
  const promptInputRef = useRef<HTMLInputElement>(null);

  // Wake lock while narrating
  useEffect(() => {
    if (state.status === 'narrating' || state.status === 'thinking') {
      requestWakeLock();
    } else {
      releaseWakeLock();
    }
  }, [state.status, requestWakeLock, releaseWakeLock]);

  // Auto-scroll narration
  useEffect(() => {
    if (narrationScrollRef.current) {
      narrationScrollRef.current.scrollTop = narrationScrollRef.current.scrollHeight;
    }
  }, [state.narrationText, state.tokens]);

  // Mute/unmute audio
  useEffect(() => {
    if (muted) audioQueue.stop();
    audioQueue.setVolume(muted ? 0 : 1);
  }, [muted, audioQueue]);

  const handleEditorMount: OnMount = (_editor, monaco) => {
    monaco.editor.defineTheme('narrator-dark', {
      base: 'vs-dark',
      inherit: true,
      rules: [
        { token: 'comment', foreground: '4a5568', fontStyle: 'italic' },
        { token: 'keyword', foreground: 'a78bfa' },
        { token: 'string', foreground: '34d399' },
        { token: 'number', foreground: 'fb923c' },
        { token: 'type', foreground: '22d3ee' },
        { token: 'function', foreground: 'f9a8d4' },
      ],
      colors: {
        'editor.background': '#00000000',
        'editor.foreground': '#e2e8f0',
        'editor.lineHighlightBackground': '#ffffff08',
        'editor.selectionBackground': '#a78bfa33',
        'editorLineNumber.foreground': '#374151',
        'editorLineNumber.activeForeground': '#6b7280',
        'editorCursor.foreground': '#22d3ee',
        'editorIndentGuide.background': '#1f2937',
        'editorIndentGuide.activeBackground': '#374151',
        'editor.inactiveSelectionBackground': '#a78bfa1a',
        'scrollbar.shadow': '#00000000',
        'scrollbarSlider.background': '#ffffff10',
        'scrollbarSlider.hoverBackground': '#ffffff20',
      },
    });
    monaco.editor.setTheme('narrator-dark');
  };

  const handleCodeChange = (value: string | undefined) => {
    const code = value ?? '';
    setEditorCode(code);

    if (changeTimer.current) clearTimeout(changeTimer.current);
    changeTimer.current = setTimeout(() => {
      if (code !== prevCodeRef.current) {
        sendCodeChange(code, editorLanguage, prevCodeRef.current);
        prevCodeRef.current = code;
      }
    }, 800);
  };

  const handlePromptSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim()) return;
    triggerHaptic(30);
    sendPrompt(prompt.trim());
    setPrompt('');
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'k' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      promptInputRef.current?.focus();
    }
  };

  const statusColor = {
    idle:       'text-gray-500',
    thinking:   'text-violet-400',
    narrating:  'text-cyan-400',
    coding:     'text-emerald-400',
    error:      'text-rose-400',
    connecting: 'text-amber-400',
  }[state.status] ?? 'text-gray-500';

  return (
    <div
      className="h-full w-full flex flex-col bg-[#030712] text-white overflow-hidden"
      style={{ background: 'radial-gradient(ellipse at 20% 0%, #0d1117 0%, #030712 60%)' }}
      onKeyDown={handleKeyDown}
      tabIndex={-1}
    >
      {/* Ambient background orbs */}
      <div className="pointer-events-none fixed inset-0 overflow-hidden z-0">
        <div className="absolute -top-40 -left-40 w-80 h-80 bg-violet-600/10 rounded-full blur-3xl animate-pulse-slow" />
        <div className="absolute top-1/3 -right-20 w-60 h-60 bg-cyan-500/8 rounded-full blur-3xl animate-pulse-slow" style={{ animationDelay: '1s' }} />
        <div className="absolute bottom-10 left-1/3 w-40 h-40 bg-emerald-500/6 rounded-full blur-2xl animate-pulse-slow" style={{ animationDelay: '2s' }} />
      </div>

      {/* Header */}
      <header className="relative z-10 flex items-center justify-between px-5 py-3 border-b border-white/5"
        style={{ background: 'rgba(3,7,18,0.85)', backdropFilter: 'blur(20px)' }}>
        <div className="flex items-center gap-3">
          <div className="relative flex items-center gap-2">
            <div className="w-8 h-8 rounded-xl bg-gradient-to-br from-cyan-500/30 to-violet-500/30 border border-white/10 flex items-center justify-center">
              <Sparkles className="w-4 h-4 text-cyan-400" />
            </div>
            <span className="font-semibold text-sm tracking-tight text-gradient">NarratorIDE</span>
          </div>

          <div className="h-4 w-px bg-white/10" />

          <div className="flex items-center gap-1.5">
            <motion.div
              className={cn('w-1.5 h-1.5 rounded-full', state.connected ? 'bg-emerald-400' : 'bg-rose-400')}
              animate={state.connected ? { scale: [1, 1.3, 1] } : { opacity: [1, 0.4, 1] }}
              transition={{ repeat: Infinity, duration: state.connected ? 3 : 1 }}
            />
            <span className="text-xs text-white/40">
              {state.connected
                ? state.latency != null ? `${state.latency}ms` : 'connected'
                : state.reconnecting ? 'reconnecting…' : 'disconnected'}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-1">
          <StatusBadge status={state.status} />

          <div className="h-4 w-px bg-white/10 mx-1" />

          <button
            onClick={() => { setMuted(m => !m); triggerHaptic(20); }}
            className="p-1.5 rounded-lg hover:bg-white/5 transition-colors"
            title={muted ? 'Unmute' : 'Mute'}
          >
            {muted
              ? <VolumeX className="w-4 h-4 text-white/40" />
              : <Volume2 className={cn('w-4 h-4', statusColor)} />}
          </button>

          <button
            onClick={() => setTerminalOpen(t => !t)}
            className={cn('p-1.5 rounded-lg transition-colors', terminalOpen ? 'bg-white/8 text-emerald-400' : 'hover:bg-white/5 text-white/40')}
            title="Toggle Terminal"
          >
            <Terminal className="w-4 h-4" />
          </button>

          <button
            onClick={() => setFullscreen(f => !f)}
            className="p-1.5 rounded-lg hover:bg-white/5 transition-colors text-white/40"
            title="Fullscreen"
          >
            <Maximize2 className="w-4 h-4" />
          </button>

          <button
            onClick={connect}
            className="p-1.5 rounded-lg hover:bg-white/5 transition-colors text-white/40"
            title="Reconnect"
          >
            <RefreshCw className={cn('w-4 h-4', state.reconnecting && 'animate-spin')} />
          </button>
        </div>
      </header>

      {/* Prompt bar */}
      <div className="relative z-10 px-4 py-2 border-b border-white/5"
        style={{ background: 'rgba(3,7,18,0.6)', backdropFilter: 'blur(20px)' }}>
        <form onSubmit={handlePromptSubmit} className="flex items-center gap-2">
          <div className="flex-1 relative flex items-center gap-2 px-3 py-2 rounded-xl border border-white/8 bg-white/4 focus-within:border-cyan-500/40 focus-within:bg-white/6 transition-all">
            <Command className="w-3.5 h-3.5 text-white/30 flex-shrink-0" />
            <input
              ref={promptInputRef}
              value={prompt}
              onChange={e => setPrompt(e.target.value)}
              placeholder="Ask the AI to build something… (⌘K)"
              className="flex-1 bg-transparent text-sm text-white/80 placeholder:text-white/25 outline-none min-w-0"
            />
            <AnimatePresence>
              {state.status === 'thinking' && (
                <motion.div
                  initial={{ opacity: 0, scale: 0.8 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.8 }}
                  className="flex gap-0.5"
                >
                  {[0, 0.15, 0.3].map((d, i) => (
                    <motion.div
                      key={i}
                      className="w-1 h-1 rounded-full bg-violet-400"
                      animate={{ y: [0, -4, 0] }}
                      transition={{ repeat: Infinity, duration: 0.6, delay: d }}
                    />
                  ))}
                </motion.div>
              )}
            </AnimatePresence>
          </div>
          <motion.button
            type="submit"
            whileTap={{ scale: 0.95 }}
            disabled={!prompt.trim() || !state.connected}
            className={cn(
              'px-3 py-2 rounded-xl text-sm font-medium flex items-center gap-1.5 transition-all',
              prompt.trim() && state.connected
                ? 'bg-gradient-to-r from-cyan-500/20 to-violet-500/20 border border-cyan-500/30 text-cyan-300 hover:from-cyan-500/30 hover:to-violet-500/30'
                : 'bg-white/4 border border-white/8 text-white/25 cursor-not-allowed',
            )}
          >
            <Zap className="w-3.5 h-3.5" />
            Build
          </motion.button>
        </form>
      </div>

      {/* Bento grid */}
      <div className="relative z-10 flex-1 grid gap-2 p-2 overflow-hidden" style={{
        gridTemplateColumns: terminalOpen ? '1fr 400px' : '1fr 360px',
        gridTemplateRows: terminalOpen ? '1fr 220px' : '1fr',
        transition: 'grid-template-columns 0.3s ease, grid-template-rows 0.3s ease',
      }}>

        {/* Editor pane */}
        <motion.div
          layout
          className="glass-panel overflow-hidden relative"
          style={{ gridRow: terminalOpen ? '1 / 3' : '1', gridColumn: '1' }}
        >
          {/* Editor toolbar */}
          <div className="flex items-center justify-between px-3 py-2 border-b border-white/5">
            <div className="flex items-center gap-2">
              <Code2 className="w-3.5 h-3.5 text-white/40" />
              <span className="text-xs text-white/50 font-mono">
                untitled.{editorLanguage === 'javascript' ? 'js' : editorLanguage}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <select
                value={editorLanguage}
                onChange={e => setEditorLanguage(e.target.value)}
                className="bg-transparent text-xs text-white/40 border border-white/8 rounded-md px-2 py-0.5 outline-none"
              >
                {['javascript', 'typescript', 'python', 'rust', 'go', 'java', 'cpp'].map(l => (
                  <option key={l} value={l}>{l}</option>
                ))}
              </select>
              <AnimatePresence>
                {(state.status === 'coding') && (
                  <motion.div
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    className="flex items-center gap-1"
                  >
                    <motion.div
                      className="w-1.5 h-1.5 rounded-full bg-emerald-400"
                      animate={{ scale: [1, 1.4, 1] }}
                      transition={{ repeat: Infinity, duration: 0.8 }}
                    />
                    <span className="text-xs text-emerald-400/70">streaming</span>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          </div>

          <Editor
            value={state.status === 'coding' && state.currentCode ? state.currentCode : editorCode}
            language={editorLanguage}
            onChange={handleCodeChange}
            onMount={handleEditorMount}
            options={{
              minimap: { enabled: false },
              fontSize: 13,
              lineHeight: 22,
              fontFamily: '"JetBrains Mono", "Fira Code", monospace',
              fontLigatures: true,
              padding: { top: 12, bottom: 12 },
              scrollBeyondLastLine: false,
              smoothScrolling: true,
              cursorBlinking: 'phase',
              cursorSmoothCaretAnimation: 'on',
              renderLineHighlight: 'gutter',
              occurrencesHighlight: 'off',
              hideCursorInOverviewRuler: true,
              overviewRulerBorder: false,
              scrollbar: {
                verticalScrollbarSize: 4,
                horizontalScrollbarSize: 4,
              },
              wordWrap: 'on',
            }}
            theme="narrator-dark"
            className="h-full"
          />
        </motion.div>

        {/* Right panel (narration + thinking) */}
        <motion.div
          layout
          className="glass-panel overflow-hidden flex flex-col"
          style={{ gridRow: '1', gridColumn: '2' }}
        >
          {/* Panel tabs */}
          <div className="flex items-center gap-1 px-3 pt-2 pb-0 border-b border-white/5">
            {(['narration', 'terminal'] as const).map(tab => (
              <button
                key={tab}
                onClick={() => setActivePanel(tab)}
                className={cn(
                  'text-xs px-3 py-1.5 rounded-t-lg transition-colors capitalize',
                  activePanel === tab
                    ? 'text-white/80 border-b-2 border-cyan-500/60'
                    : 'text-white/30 hover:text-white/50',
                )}
              >
                {tab === 'narration' ? <span className="flex items-center gap-1"><Mic className="w-3 h-3" />Narration</span> : <span className="flex items-center gap-1"><Terminal className="w-3 h-3" />Terminal</span>}
              </button>
            ))}
            <div className="flex-1" />
            <span className="text-xs text-white/20 font-mono capitalize">{state.persona}</span>
          </div>

          <div className="flex-1 overflow-hidden">
            <AnimatePresence mode="wait">
              {activePanel === 'narration' ? (
                <motion.div
                  key="narration"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  className="h-full flex flex-col"
                >
                  {/* Thinking section */}
                  <AnimatePresence>
                    {state.status === 'thinking' && state.thinking && (
                      <motion.div
                        initial={{ height: 0, opacity: 0 }}
                        animate={{ height: 'auto', opacity: 1 }}
                        exit={{ height: 0, opacity: 0 }}
                        className="overflow-hidden border-b border-white/5"
                      >
                        <div className="px-4 py-3">
                          <div className="flex items-center gap-1.5 mb-2">
                            <Cpu className="w-3 h-3 text-violet-400" />
                            <span className="text-xs text-violet-400/70 font-medium">Thinking</span>
                          </div>
                          <p className="text-xs text-white/30 leading-relaxed font-mono max-h-20 overflow-y-auto custom-scrollbar shimmer-text">
                            {state.thinking.slice(-400)}
                          </p>
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>

                  {/* Narration stream */}
                  <div
                    ref={narrationScrollRef}
                    className="flex-1 px-4 py-3 overflow-y-auto custom-scrollbar space-y-1"
                  >
                    <AnimatePresence>
                      {state.narrationText ? (
                        <motion.div
                          initial={{ opacity: 0 }}
                          animate={{ opacity: 1 }}
                          className="space-y-3"
                        >
                          <div className="flex items-start gap-2">
                            <div className={cn('mt-0.5 w-5 h-5 rounded-full flex items-center justify-center flex-shrink-0',
                              state.status === 'narrating' ? 'bg-cyan-500/20' : 'bg-white/5')}>
                              {state.status === 'narrating'
                                ? <Mic className="w-2.5 h-2.5 text-cyan-400" />
                                : <MicOff className="w-2.5 h-2.5 text-white/30" />}
                            </div>
                            <p className="text-sm text-white/75 leading-relaxed">
                              {state.narrationText}
                              {state.status === 'narrating' && (
                                <motion.span
                                  className="inline-block w-0.5 h-4 bg-cyan-400 ml-0.5 align-middle"
                                  animate={{ opacity: [1, 0] }}
                                  transition={{ repeat: Infinity, duration: 0.7 }}
                                />
                              )}
                            </p>
                          </div>

                          {/* Token stream visualization */}
                          <AnimatePresence>
                            {state.status === 'narrating' && state.tokens.length > 0 && (
                              <motion.div
                                initial={{ opacity: 0, height: 0 }}
                                animate={{ opacity: 1, height: 'auto' }}
                                exit={{ opacity: 0, height: 0 }}
                                className="flex flex-wrap gap-1 pt-2"
                              >
                                {state.tokens.slice(-20).map((t, i) => (
                                  <motion.span
                                    key={`${i}-${t}`}
                                    initial={{ opacity: 0, scale: 0.8 }}
                                    animate={{ opacity: 1 - (i / 20) * 0.6, scale: 1 }}
                                    className="text-xs text-cyan-400/50 font-mono"
                                  >
                                    {t}
                                  </motion.span>
                                ))}
                              </motion.div>
                            )}
                          </AnimatePresence>
                        </motion.div>
                      ) : (
                        <motion.div
                          key="empty"
                          initial={{ opacity: 0 }}
                          animate={{ opacity: 1 }}
                          className="flex flex-col items-center justify-center h-full gap-3 py-8"
                        >
                          <div className="w-12 h-12 rounded-2xl bg-white/4 border border-white/8 flex items-center justify-center">
                            <Activity className="w-5 h-5 text-white/20" />
                          </div>
                          <div className="text-center">
                            <p className="text-xs text-white/25">Start coding for narration</p>
                            <p className="text-xs text-white/15 mt-0.5">or use the prompt bar above</p>
                          </div>
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </div>

                  {/* Tone/persona footer */}
                  <div className="px-4 py-2 border-t border-white/5 flex items-center gap-2">
                    <div className="flex items-center gap-1.5">
                      <ChevronRight className="w-3 h-3 text-white/20" />
                      <span className="text-xs text-white/30 capitalize">{state.tone}</span>
                    </div>
                    <div className="h-3 w-px bg-white/10" />
                    <span className="text-xs text-white/20 capitalize">{state.currentLanguage}</span>
                    <div className="flex-1" />
                    {state.status !== 'idle' && (
                      <motion.div
                        className="flex items-center gap-1"
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                      >
                        <div className={cn('w-1 h-1 rounded-full', statusColor.replace('text-', 'bg-'))} />
                        <span className={cn('text-xs capitalize', statusColor)}>{state.status}</span>
                      </motion.div>
                    )}
                  </div>
                </motion.div>
              ) : (
                <motion.div
                  key="terminal-panel"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  className="h-full"
                >
                  <TerminalPanel wsUrl={`${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/ws/terminal`} />
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </motion.div>

        {/* Bottom terminal (docked) */}
        <AnimatePresence>
          {terminalOpen && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              className="glass-panel overflow-hidden"
              style={{ gridRow: '2', gridColumn: '1' }}
            >
              <div className="flex items-center gap-2 px-3 py-1.5 border-b border-white/5">
                <Terminal className="w-3.5 h-3.5 text-emerald-400" />
                <span className="text-xs text-white/40">Terminal</span>
                <div className="flex-1" />
                <button
                  onClick={() => setTerminalOpen(false)}
                  className="text-xs text-white/20 hover:text-white/40 transition-colors"
                >
                  ✕
                </button>
              </div>
              <TerminalPanel
                wsUrl={`${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/ws/terminal`}
              />
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* Fullscreen overlay (command palette placeholder) */}
      <AnimatePresence>
        {fullscreen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-start justify-center pt-24"
            style={{ background: 'rgba(3,7,18,0.8)', backdropFilter: 'blur(20px)' }}
            onClick={() => setFullscreen(false)}
          >
            <motion.div
              initial={{ y: -20, scale: 0.95 }}
              animate={{ y: 0, scale: 1 }}
              exit={{ y: -20, scale: 0.95 }}
              className="glass-panel w-full max-w-lg p-4"
              onClick={e => e.stopPropagation()}
            >
              <p className="text-sm text-white/40 text-center py-4">
                Command palette coming soon. Press <kbd className="px-1.5 py-0.5 bg-white/8 border border-white/12 rounded text-xs">Esc</kbd> to close.
              </p>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );

  // Reconnect helper accessible from JSX (declared inside component)
  function connect() {
    // Trigger reconnect by resetting the WS — handled by the hook's reconnect
    window.dispatchEvent(new CustomEvent('narrator-reconnect'));
  }
}
