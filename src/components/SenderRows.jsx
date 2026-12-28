import React from 'react';
import { SenderCollection } from './ui/primitives.js';

/** The rows of the list grouped by sender. */
export function SenderRows({ virtualizer, items, label, handlers, children }) {
  if (SenderCollection) return <SenderCollection {...{virtualizer, items, label, handlers}}>{children}</SenderCollection>;
  return <div style={{ height: virtualizer.getTotalSize() + 'px', position: 'relative' }}>
    {virtualizer.getVirtualItems().map(vr => items[vr.index] && (
      <div key={vr.key} data-index={vr.index}
        style={{ position: 'absolute', top: 0, width: '100%', height: vr.size + 'px', transform: `translateY(${vr.start}px)` }}>
        {children(items[vr.index], vr.index)}
      </div>
    ))}
  </div>;
}
