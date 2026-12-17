import React, { forwardRef } from 'react';
import { GridList, GridListItem } from 'react-aria-components';

// Account and folder rows can contain more than one action (reauth, fold, pin).
// A GridList keeps those buttons independently operable.
export const NavigationList = GridList;
export const NavigationItem = forwardRef(function NavigationItem(
  { children, onContextMenu, onClickCapture, ...props },
  ref,
) {
  return (
    <GridListItem
      ref={ref}
      {...props}
      render={(dom) => (
        <div {...dom} onClickCapture={onClickCapture} onContextMenu={onContextMenu} />
      )}
    >
      {children}
    </GridListItem>
  );
});
