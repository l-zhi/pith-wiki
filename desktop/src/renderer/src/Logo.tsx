import React from 'react';
import pithIcon from '../icon.svg?url';

export function LogoMark({
  size,
  decorative = false,
  style,
}: {
  size: number;
  decorative?: boolean;
  style?: React.CSSProperties;
}) {
  return (
    <img
      src={pithIcon}
      width={size}
      height={size}
      alt={decorative ? '' : 'Pith'}
      style={{ display: 'block', flex: 'none', ...style }}
    />
  );
}

export function LogoLockup({ size, fontSize, gap }: { size: number; fontSize: number; gap: number }) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap }}>
      <LogoMark size={size} decorative />
      <span
        style={{
          fontSize,
          fontWeight: 700,
          letterSpacing: 'var(--tracking-tight, -0.022em)',
          lineHeight: 1,
          color: 'var(--text-primary)',
        }}
      >
        Pith
      </span>
    </span>
  );
}
