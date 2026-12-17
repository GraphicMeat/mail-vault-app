import { useLayoutEffect, useState } from 'react';
import { useWindowSize as useBrowserSize } from '../../hooks/app/useWindowSize.js?baseline';

// In the review shell the app shares the viewport with the comparison UI.
// Measure CSS pixels inside the zoomed workspace for pane layout and resizing.
function useWorkspaceSize() {
  const [size, setSize] = useState(() => ({
    windowWidth: window.innerWidth,
    windowHeight: window.innerHeight,
  }));
  useLayoutEffect(() => {
    const workspace = document.querySelector('.demo-app-wrap');
    if (!workspace) return;
    const update = () =>
      setSize({
        windowWidth: workspace.clientWidth,
        windowHeight: workspace.clientHeight,
      });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(workspace);
    return () => observer.disconnect();
  }, []);
  return size;
}

export const useWindowSize =
  new URLSearchParams(location.search).get('controls') === 'original'
    ? useBrowserSize
    : useWorkspaceSize;
