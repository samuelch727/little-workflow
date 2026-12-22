'use client';

import { useState } from 'react';
import { Check, Copy } from 'lucide-react';

export function CopyCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // The command stays on the page to select by hand.
    }
  }

  return (
    <div className="copy-command">
      {/* Break only between words, so a flag stays in one piece. */}
      <code>{command.split(' ').flatMap((word, index) => index ? [' ', <span key={index}>{word}</span>] : [word])}</code>
      <button type="button" onClick={() => void copy()} aria-label={copied ? 'Copied' : 'Copy command'}>
        {copied ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />}
      </button>
    </div>
  );
}
