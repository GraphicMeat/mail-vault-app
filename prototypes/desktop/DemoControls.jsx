import React, { useState } from 'react';
import { Sun, Moon, RotateCcw, LayoutPanelTop } from 'lucide-react';
import { useThemeStore } from '../../src/stores/themeStore';
import { resetDemoSession } from '../../src/demo/runtime';
import { Sheet } from './Sheet';

export function DemoControls() {
  const dark = useThemeStore((s) => s.theme === 'dark');
  const [reset, setReset] = useState(false);
  const title = dark ? 'Use light theme' : 'Use dark theme';
  const Icon = dark ? Sun : Moon;
  return (
    <div className="desk-demo">
      <button
        className="demo-gallery"
        type="button"
        onClick={() => window.dispatchEvent(new CustomEvent('demo-tests'))}
      >
        <LayoutPanelTop size={16} /> Test center
      </button>
      <button
        className="desk-icon"
        type="button"
        aria-label={title}
        title={title}
        onClick={() => useThemeStore.getState().toggleTheme()}
      >
        <Icon size={16} />
      </button>
      <button
        className="desk-icon"
        type="button"
        aria-label="Reset demo"
        title="Reset demo"
        onClick={() => setReset(true)}
      >
        <RotateCcw size={15} />
      </button>
      {reset && (
        <Sheet
          title="Reset demo mailbox?"
          onClose={() => setReset(false)}
          footer={
            <>
              <button onClick={() => setReset(false)}>Cancel</button>
              <button
                className="desk-primary"
                onClick={async () => {
                  await resetDemoSession();
                  location.reload();
                }}
              >
                Reset demo
              </button>
            </>
          }
        >
          <p>
            This restores the sample mail, contacts, notes and settings in this browser. Your changes to the
            demo will be lost.
          </p>
        </Sheet>
      )}
    </div>
  );
}
