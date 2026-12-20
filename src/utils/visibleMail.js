// The list's committed presentation order is shared with commands that run
// outside React. An empty list is distinct from a list that isn't mounted.
let current;
export const visibleMail = () => current?.ordered;
export const listScope = () => current?.scope;
export const visibleExplorer = () => current?.explorer;

export function publishVisibleMail(next) {
  current = next;
  return () => {
    if (current === next) current = undefined;
  };
}
