import { motion } from 'framer-motion';
import { clsx } from 'clsx';
import type { NarratorStatus } from '../types';

interface Props {
  status: NarratorStatus;
}

const CONFIG = {
  idle:       { label: 'idle',       color: 'bg-gray-800 text-gray-500',    dot: 'bg-gray-600' },
  thinking:   { label: 'thinking',   color: 'bg-violet-500/10 text-violet-300', dot: 'bg-violet-400' },
  narrating:  { label: 'narrating',  color: 'bg-cyan-500/10 text-cyan-300',     dot: 'bg-cyan-400' },
  coding:     { label: 'coding',     color: 'bg-emerald-500/10 text-emerald-300', dot: 'bg-emerald-400' },
  error:      { label: 'error',      color: 'bg-rose-500/10 text-rose-300',    dot: 'bg-rose-400' },
  connecting: { label: 'connecting', color: 'bg-amber-500/10 text-amber-300',  dot: 'bg-amber-400' },
};

export function StatusBadge({ status }: Props) {
  const cfg = CONFIG[status] ?? CONFIG.idle;

  return (
    <motion.div
      layout
      className={clsx(
        'flex items-center gap-1.5 px-2 py-1 rounded-lg text-xs font-medium border border-white/5',
        cfg.color,
      )}
    >
      <motion.div
        className={clsx('w-1.5 h-1.5 rounded-full', cfg.dot)}
        animate={
          status === 'thinking'  ? { scale: [1, 1.5, 1], opacity: [1, 0.5, 1] } :
          status === 'narrating' ? { scale: [1, 1.3, 1] } :
          status === 'coding'    ? { y: [0, -2, 0] } :
          {}
        }
        transition={{ repeat: Infinity, duration: status === 'thinking' ? 0.8 : 1 }}
      />
      <motion.span layout>{cfg.label}</motion.span>
    </motion.div>
  );
}
