import React, { forwardRef, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  Button,
  Dialog,
  ListBox,
  ListBoxItem,
  Separator,
  Menu,
  MenuItem as Action,
  Modal,
  ModalOverlay,
} from 'react-aria-components';
import { registerPopoverLayer } from '../../hooks/useDialogA11y';
import { useViewportShift } from '../../hooks/useViewportShift';
import { useT } from '../../i18n/index.js';


// The caller provides screen coordinates (including context-menu clicks).
// A transparent dismissable overlay keeps those coordinates independent of
// the position of whichever button currently has keyboard focus.
export const Popover = forwardRef(function Panel(
      {
        open,
        onClose,
        style = {},
        variant = 'menu',
        role,
        z,
        handlesTab,
        sheet: asSheet = true,
        className = '',
        children,
        ...rest
      },
      ref,
    ) {
      const t = useT();
      const node = useRef(null);
      // On the phone every menu is a bottom sheet with finger-sized rows, never a box at the tap
      // (`sheet={false}`: a panel drawn at its spot, the quick actions wheel). A picker under a field
      // (no menu role: Combobox, EmailSelector) stays under it.
      const sheet = asSheet && variant === 'menu' && role === 'menu'
        && typeof document !== 'undefined' && document.documentElement.matches('[data-shell="mobile"], [data-phone-preview]');
      useViewportShift(node, open && !sheet, [style.left, style.top, style.bottom, style.right]);
      useEffect(
        () => (open ? registerPopoverLayer(onClose, { handlesTab: true }) : undefined),
        [open, onClose],
      );
      const classes =
        variant === 'menu'
          ? 'bg-mail-bg rounded-lg py-1 min-w-[160px]'
          : 'bg-mail-surface rounded-xl p-4';
      if (!open) return null;
      if (role === 'listbox') {
        // Keep the text editor focused while its slash suggestions are visible.
        const items = React.Children.toArray(children);
        return createPortal(
          <div
            ref={node}
            className={'review-panel review-slash ' + classes + ' ' + className}
            style={style}
          >
            <ListBox
              ref={ref}
              {...rest}
              selectionMode="single"
              selectedKeys={items.filter((i) => i.props['aria-selected']).map((i) => i.key)}
            >
              {items.map(({ key, props: item }) => (
                <ListBoxItem
                  key={key}
                  id={key}
                  textValue={itemText(item.children)}
                  className={menuStyle(item.tone, item.className)}
                  onHoverStart={item.onMouseMove}
                  render={(dom) => <div {...dom} onMouseDown={item.onMouseDown} />}
                >
                  {item.children}
                </ListBoxItem>
              ))}
            </ListBox>
          </div>,
          document.body,
        );
      }
      return (
        <ModalOverlay
          isOpen
          isDismissable
          onOpenChange={(v) => {
            if (!v) onClose?.();
          }}
          className={'review-overlay ' + (sheet ? 'review-sheet-scrim ' : '') + (z || '')}
        >
          <Modal
            ref={node}
            className={'review-panel border border-mail-border ' + (sheet ? 'review-sheet' : classes) + ' ' + className}
            style={sheet ? undefined : style}
            data-fold-slot={sheet ? 'sheet' : undefined}
            data-capture-exclude=""
          >
            <Dialog
              aria-label={rest['aria-label'] || rest.title || t('common.options')}
              className="review-panel-content"
            >
              {role === 'menu' ? (
                <Actions {...rest} ref={ref}>
                  {children}
                </Actions>
              ) : (
                <div
                  {...rest}
                  ref={ref}
                  role={role === 'dialog' ? undefined : role}
                  onClick={(e) => e.stopPropagation()}
                >
                  {children}
                </div>
              )}
            </Dialog>
          </Modal>
        </ModalOverlay>
      );
    });

function menuStyle(tone, className) {
  return (
    'review-menu-item ' + (tone === 'danger' ? 'text-mail-danger ' : 'text-mail-text ') + className
  );
}
export const MenuItem = function MenuItem({
      tone = 'default',
      className = '',
      disabled,
      children,
      role = 'menuitem',
      ...props
    }) {
      return (
        <Button
          {...props}
          isDisabled={disabled}
          render={(dom) => (
            <button {...dom} role={role} title={props.title} aria-checked={props['aria-checked']} />
          )}
          className={menuStyle(tone, className)}
        >
          {children}
        </Button>
      );
    };

function itemText(children) {
  return React.Children.toArray(children)
    .map((c) => (typeof c === 'string' ? c : c.props?.children ? itemText(c.props.children) : ''))
    .join(' ')
    .trim();
}
// React generates local keys for each Fragment. Preserve the parent path
// so e.g. the first action in a submenu cannot replace the first menu item.
function flatten(children, prefix = '') {
  return React.Children.toArray(children).flatMap((child) => {
    if (!React.isValidElement(child)) return [child];
    const key = prefix + child.key;
    if (child.type === React.Fragment) return flatten(child.props.children, key + '/');
    return [prefix ? React.cloneElement(child, { key }) : child];
  });
}

// Keep non-menu content (palette, date picker, headings) outside the menu.
const Actions = forwardRef(function Actions({ children, role, onKeyDown, onClick, ...props }, ref) {
  const t = useT();
  const items = flatten(children);
  const isAction = (i) => i.type === MenuItem || i.props?.role?.startsWith('menuitem');
  const actions = items.filter(isAction);
  const first = items.findIndex(isAction);
  const controls = items.filter((i) => !isAction(i) && i.props?.role !== 'separator');
  const label = props['aria-label'] || t('common.options');
  const radios = actions.filter((i) => i.props.role === 'menuitemradio');
  const checked = actions.filter((i) => i.props['aria-checked']);
  const menu = (
    <Menu
      aria-label={label}
      selectionMode={
        radios.length
          ? 'single'
          : actions.some((i) => i.props.role === 'menuitemcheckbox')
            ? 'multiple'
            : 'none'
      }
      selectedKeys={checked.map((i) => i.key)}
      className="review-actions"
    >
      {items.map((child, index) => {
        if (child.props?.role === 'separator')
          return <Separator key={index} className={child.props.className} />;
        if (!isAction(child)) return null;
        const {
          role,
          tone,
          disabled,
          children,
          className = '',
          onClick,
          type,
          'aria-checked': checked,
          ...rest
        } = child.props;
        return (
          <Action
            {...rest}
            key={child.key}
            id={child.key}
            isDisabled={disabled}

            onPress={
              onClick
                ? (event) =>
                    onClick({
                      ...event,
                      currentTarget: event.target,
                      stopPropagation() {
                        /* Press events stop at the item by default. */
                      },
                    })
                : undefined
            }
            onHoverStart={rest.onMouseEnter}
            onHoverEnd={rest.onMouseLeave}

            textValue={rest['aria-label'] || itemText(children) || rest.title || label}
            className={child.type === MenuItem ? menuStyle(tone, className) : className}
          >
            {children}
          </Action>
        );
      })}
    </Menu>
  );
  return (
    <div
      {...props}
      ref={ref}
      onClick={(e) => {
        e.stopPropagation();
        onClick?.(e);
      }}
    >
      {first > 0 && controls.slice(0, first)}
      {actions.length > 0 && menu}
      {controls.slice(Math.max(first, 0))}
    </div>
  );
});
export const actionMenu = Actions;
