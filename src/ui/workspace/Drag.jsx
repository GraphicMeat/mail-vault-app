import React, { useRef } from 'react';
import {
  Button,
  GridList,
  GridListItem,
  useDragAndDrop,
  useDrag,
  useDrop,
  Text,
  Tooltip,
  TooltipTrigger,
} from 'react-aria-components';
import { Field } from '../../ui/aria/fields';
import { GripVertical, X } from 'lucide-react';
import { useT } from '../../components/settings/views/viewContext';

export const ActionOrder = function ActionOrder({ entries, onReorder, onRemove, onColor, palette, children }) {
      const t = useT();
      const { dragAndDropHooks } = useDragAndDrop({
        getItems: (keys) =>
          entries.filter((e) => keys.has(e.id)).map((e) => ({ 'text/plain': e.label })),
        onReorder({ keys, target }) {
          if (keys.has(target.key)) return;
          const ids = entries.map((e) => e.id).filter((id) => !keys.has(id));
          ids.splice(ids.indexOf(target.key) + (target.dropPosition === 'after' ? 1 : 0), 0, ...keys);
          onReorder(ids);
        },
      });
      return (
        <div className="quick-actions-strip-row">
          <GridList
            className="quick-actions-strip review-reorder"
            aria-label={t('quickActions.actionList')}
            orientation="horizontal"
            dragAndDropHooks={dragAndDropHooks}
          >
            {entries.map((entry, i) => (
              <GridListItem
                key={entry.id}
                id={entry.id}
                textValue={entry.label}
                data-entry={entry.id}
                className="quick-actions-chip"
                data-colored={!!entry.editorColor}
                style={
                  entry.editorColor ? { '--quick-action-editor-color': entry.editorColor } : undefined
                }
              >
                <Button
                  slot="drag"
                  className="quick-actions-chip-grip"
                  aria-label={t('quickActions.reorder', { name: entry.label })}
                >
                  <GripVertical size={12} />
                </Button>
                <Text className="quick-actions-chip-name">{entry.label}</Text>
                {palette === 'custom' && entry.editorColor && (
                  <Field
                    type="color"
                    className="quick-actions-chip-color"
                    aria-label={t('quickActions.color') + ' ' + entry.label}
                    value={entry.color || '#a0a0b6'}
                    onChange={(e) => onColor(i, e.target.value)}
                  />
                )}
                <Button
                  className="quick-actions-remove"
                  aria-label={t('quickActions.removeAction') + ' ' + entry.label}
                  onPress={() => onRemove(i)}
                >
                  <X size={13} />
                </Button>
              </GridListItem>
            ))}
          </GridList>
          {children}
        </div>
      );
    };

// The keyboard's drag (Enter picks up, Tab moves, Enter drops), and the spot a
// pointer's drag starts from and ends on. The pointer's own drag is the field's
// (ViewEditorView: `onCarry`), not the native one: the desktop shell takes
// native drops for files, and the phone's web view never drops at all.
// Only accept drags from this field. Do not copy search words into the
// native transfer data, or deserialize a word position from another window.
export const QueryDrop = function QueryDrop({
      scope,
      prefix,
      target,
      item,
      commit,
      label,
      hint,
      children,
      className,
      onPress,
      onCarry,
      ...props
    }) {
      const ref = useRef(null);
      const type = 'application/x-mailvault-' + prefix.toLowerCase();
      const { dropProps, isDropTarget } = useDrop({
        ref,
        getDropOperation: (types) => (types.has(type) && scope.current ? 'move' : 'cancel'),
        onDrop: () => {
          if (scope.current) commit(scope.current, target);
        },
      });
      const { dragButtonProps, isDragging } = useDrag({
        hasDragButton: true,
        isDisabled: !item,
        getItems: () => [{ [type]: 'move' }],
        onDragStart: () => {
          scope.current = item;
        },
        onDragEnd: () => {
          scope.current = null;
        },
      });
      return (
        <div
          {...props}
          {...dropProps}
          ref={ref}
          aria-label={label}
          className={className + (isDropTarget ? ' is-over' : '') + (isDragging ? ' is-dragging' : '')}
        >
          {item && (
            <span onPointerDownCapture={onCarry} className="review-query-grip">
              <TooltipTrigger delay={300}>
                <Button
                  {...dragButtonProps}
                  aria-label={label}
                  onPress={(e) => {
                    dragButtonProps.onPress?.(e);
                    if (e.pointerType !== 'keyboard') onPress?.();
                  }}
                >
                  {label}
                </Button>
                {hint && <Tooltip className="ios-tooltip" offset={10}>{hint}</Tooltip>}
              </TooltipTrigger>
            </span>
          )}
          {children}
        </div>
      );
    };
