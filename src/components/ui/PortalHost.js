import { createContext } from 'react';

// React Aria makes everything outside an open drawer inert. Overlays opened
// by its children stay in that focus scope. Other portals still use the body.
export const PortalHost = createContext(null);
