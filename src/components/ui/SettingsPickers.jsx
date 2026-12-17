// The standard shell keeps the existing navigation and side-by-side list.
export function usePhone() {
  return false;
}
export function FeaturePicker({ children, onSelect }) {
  return children(onSelect);
}
