import { useLayoutEffect, useState } from 'react';

// Under the demo header the app shares the viewport with it: measure CSS pixels inside the
// zoomed workspace for pane layout and resizing. A device frame has no header: the window.
export function useWindowSize() {
  const [size, setSize] = useState(() => ({
    windowWidth: window.innerWidth,
    windowHeight: window.innerHeight,
  }));
  useLayoutEffect(() => {
    const workspace = document.querySelector('.demo-app-wrap');
    const update = () =>
      setSize({
        windowWidth: workspace ? workspace.clientWidth : window.innerWidth,
        windowHeight: workspace ? workspace.clientHeight : window.innerHeight,
      });
    update();
    if (!workspace) {
      window.addEventListener('resize', update);
      return () => window.removeEventListener('resize', update);
    }
    const observer = new ResizeObserver(update);
    observer.observe(workspace);
    return () => observer.disconnect();
  }, []);
  return size;
}
