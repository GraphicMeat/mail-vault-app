import React, { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';

/** The refresh icon: turns in the accent colour while `spinning`, and when that ends it finishes the turn it is in
 *  instead of stopping at an angle. */
export function RefreshIcon({ spinning, className = '', ...props }) {
  const ref = useRef(null);
  const [turning, setTurning] = useState(!!spinning);
  if (spinning && !turning) setTurning(true);
  useEffect(() => {
    const icon = ref.current;
    if (spinning || !turning || !icon) return undefined;
    const rest = () => setTurning(false);
    icon.addEventListener('animationiteration', rest);
    return () => icon.removeEventListener('animationiteration', rest);
  }, [spinning, turning]);
  return <RefreshCw ref={ref} {...props} className={`${className} ${turning ? 'animate-spin' : ''} ${spinning ? '!text-mail-accent-text' : ''}`.trim()} />;
}
