import { useMailStore } from '../stores/mailStore';
import { useViewStore } from '../stores/viewStore';

/** Whether mail is on its way into the list: what turns the refresh icon on every device. */
export function useMailLoading() {
  const list = useMailStore(s => !!(s.loading || s.loadingMore || s.manualRefreshSpinning || s.mailLoads));
  const view = useViewStore(s => !!s.activeViewId && !!(s.loading || s.loadingMore));
  return list || view;
}
