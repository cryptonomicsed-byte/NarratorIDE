import { useEffect, useRef } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';

interface Props {
  wsUrl: string;
}

export function TerminalPanel({ wsUrl }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const fitRef = useRef<FitAddon | null>(null);

  useEffect(() => {
    if (!containerRef.current) return;

    const term = new XTerm({
      theme: {
        background:  'transparent',
        foreground:  '#e2e8f0',
        cursor:      '#22d3ee',
        cursorAccent:'#030712',
        black:       '#1e293b',
        brightBlack: '#334155',
        red:         '#fb7185',
        brightRed:   '#f43f5e',
        green:       '#34d399',
        brightGreen: '#10b981',
        yellow:      '#fbbf24',
        brightYellow:'#f59e0b',
        blue:        '#60a5fa',
        brightBlue:  '#3b82f6',
        magenta:     '#a78bfa',
        brightMagenta:'#8b5cf6',
        cyan:        '#22d3ee',
        brightCyan:  '#06b6d4',
        white:       '#e2e8f0',
        brightWhite: '#f8fafc',
      },
      fontFamily: '"JetBrains Mono", "Fira Code", monospace',
      fontSize: 13,
      lineHeight: 1.5,
      cursorBlink: true,
      cursorStyle: 'bar',
      scrollback: 2000,
      allowTransparency: true,
    });

    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(containerRef.current);
    fit.fit();

    termRef.current = term;
    fitRef.current = fit;

    // Connect WebSocket
    let ws: WebSocket;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let destroyed = false;

    const connectWS = () => {
      if (destroyed) return;
      try {
        ws = new WebSocket(wsUrl);
        wsRef.current = ws;

        ws.onopen = () => {
          term.write('\x1b[32m● Connected\x1b[0m\r\n');
          // Send initial resize
          ws.send(JSON.stringify({ type: 'terminal-resize', cols: term.cols, rows: term.rows }));
        };

        ws.onmessage = (ev) => {
          try {
            const msg = JSON.parse(ev.data as string);
            if (msg.type === 'terminal-output' || msg.type === 'output') {
              term.write(msg.data ?? msg.content ?? '');
            }
          } catch {
            // Raw terminal data
            term.write(ev.data as string);
          }
        };

        ws.onclose = () => {
          if (!destroyed) {
            term.write('\r\n\x1b[31m● Disconnected. Reconnecting…\x1b[0m\r\n');
            reconnectTimer = setTimeout(connectWS, 2000);
          }
        };

        ws.onerror = () => ws.close();
      } catch { /* ignore */ }
    };

    connectWS();

    // Forward keystrokes
    const dataDispose = term.onData((data) => {
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: 'terminal-input', data }));
      }
    });

    // Resize observer
    const resizeObserver = new ResizeObserver(() => {
      try {
        fit.fit();
        if (wsRef.current?.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: 'terminal-resize', cols: term.cols, rows: term.rows }));
        }
      } catch { /* ignore */ }
    });
    if (containerRef.current) resizeObserver.observe(containerRef.current);

    return () => {
      destroyed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      dataDispose.dispose();
      resizeObserver.disconnect();
      wsRef.current?.close();
      term.dispose();
    };
  }, [wsUrl]);

  return (
    <div
      ref={containerRef}
      className="h-full w-full"
      style={{ padding: '4px' }}
    />
  );
}
