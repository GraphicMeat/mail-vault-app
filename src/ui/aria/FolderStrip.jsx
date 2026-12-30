import React, { useCallback, useState } from 'react';
import { useT } from '../../i18n';
import { Button, Toolbar } from 'react-aria-components';
import { ChevronLeft, ChevronRight } from 'lucide-react';

import { useHorizontalStrip } from './useHorizontalStrip';
export { scrollStrip as scrollFolders } from './useHorizontalStrip';

export function FolderStrip({ className, children, ...props }) {
  const t = useT();
  const mobile = className === 'mv-folder-tabs';
  const Root = mobile ? 'nav' : 'div';
  const [edges, setEdges] = useState(0);
  const updateEdges = useCallback(el => {
    const max = el.scrollWidth - el.clientWidth;
    const rtl = getComputedStyle(el).direction === 'rtl';
    const left = rtl ? max + el.scrollLeft : el.scrollLeft;
    const available =
      el.clientWidth +
      Array.from(el.parentElement.children)
        .filter((b) => b !== el)
        .reduce((n, b) => n + b.offsetWidth, 0);
    setEdges(el.scrollWidth <= available + 1 ? 0 : (left > 1 ? 1 : 0) | (left < max - 1 ? 2 : 0));
  }, []);
  const ref = useHorizontalStrip(updateEdges);
  const step = (left, Icon) =>
    edges ? (
      <Button
        className="folder-step"
        aria-label={t('sidebar.folderTabs') + ' · ' + (left ? t('common.previous') : t('common.next'))}
        isDisabled={!(edges & (left ? 1 : 2))}
        onPress={() => {
          const el = ref.current;
          el.scrollLeft += (left ? -1 : 1) * Math.max(60, el.clientWidth * 0.75);
        }}
      >
        <Icon size={16} />
      </Button>
    ) : null;
  return (
    <Root {...props} className={'folder-strip ' + (mobile ? className : '')}>
      {step(true, ChevronLeft)}
      <Toolbar
        aria-label={props['aria-label'] || t('sidebar.folders')}
        ref={ref}
        className={mobile ? 'folder-rail' : className}
      >
        {children}
      </Toolbar>
      {step(false, ChevronRight)}
    </Root>
  );
}
