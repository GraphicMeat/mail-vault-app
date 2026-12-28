import { useEffect, useRef } from 'react';

/// The ref for a field in a sheet: while its list is open the field sits at the top of the sheet.
/// Over a phone's keyboard the sheet has room for little more than the field, and the list needs
/// that room. The keyboard may come after the list, so a sheet that changes size moves it again.
export function useListRoom(listed) {
  const field = useRef(null);
  useEffect(() => {
    const sheet = listed && field.current?.closest('.desk-sheet-body');
    if (!sheet) return undefined;
    // Not scrollIntoView: it also moves the sheet itself, its title and Close with it.
    const move = () => { sheet.scrollTop += field.current.getBoundingClientRect().top - sheet.getBoundingClientRect().top; };
    move();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(move);
    observer.observe(sheet);
    return () => observer.disconnect();
  }, [listed]);
  return field;
}
