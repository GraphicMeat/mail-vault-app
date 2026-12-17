import React, { createContext, useContext, useState } from 'react';
import { GridList } from 'react-aria-components';
import { ListItem } from '../../ui/aria/IOSListItem';
import { useT } from '../../mobile/i18n';
export { ReviewCell } from '../../ui/aria/MailCell';

const Reveal = createContext(null);
export function ReviewRows({ children }) {
  const state = useState(null);
  const t = useT();
  return (
    <Reveal.Provider value={state}>
      <GridList aria-label={t('workspace.messages')} className="mobile-grid">
        {children}
      </GridList>
    </Reveal.Provider>
  );
}
export function ReviewItem(props) {
  const state = useContext(Reveal);
  if (!state)
    return (
      <ReviewRows>
        <ReviewItem {...props} />
      </ReviewRows>
    );
  const [shown, reveal] = state;
  const {
    index,
    slot,
    active,
    style,
    checked,
    initialSwipe,
    onAction,
    onSwipe,
    leading,
    trailing,
    children,
  } = props;
  return (
    <ListItem
      id={index}
      data-index={index}
      data-loaded={children ? '1' : '0'}
      data-current={active || undefined}
      data-checked={checked || undefined}
      style={{ ...style, position: 'absolute', top: 0 }}
      faceRef={slot}
      isDisabled={!children}
      checked={checked}
      shown={shown === index || (shown == null && !!initialSwipe)}
      reveal={reveal}
      initialSwipe={initialSwipe}
      onAction={shown === index ? () => reveal(null) : onAction}
      leading={leading}
      onLeading={leading ? () => onSwipe('leading') : undefined}
      trailingClass={trailing?.className}
      deleteLabel={trailing?.label}
      onRemove={trailing ? () => onSwipe('trailing') : undefined}
    >
      {children}
    </ListItem>
  );
}
