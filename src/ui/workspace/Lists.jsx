import { rowWindow, rowPosition } from './rowWindow';
import { ListItem } from '../aria/IOSListItem';
import {Timeline as AriaTimeline} from '../../ui/aria/Timeline';
import React from 'react';
import {
  Button,
  GridList,
  GridListItem,
  Tree,
  TreeItem,
  TreeItemContent,
  Text,
  useDragAndDrop,
  DropZone,
} from 'react-aria-components';
import { ChevronRight, GripVertical } from 'lucide-react';
import { mailboxLabel } from '../../utils/imapUtf7';
import { useT, useViewEnv } from '../../components/settings/views/viewContext';
import { usePrivateAttr } from '../../hooks/usePrivacy';
import { getSenderName } from '../../utils/emailParser';
import { ReorderListView as PointerReorder } from '../../components/settings/views/ReorderListView.jsx?baseline';
import './lists.css';
import { subjectText } from '../../i18n/subjectText';


export const FolderCollection = function FolderCollection({
      nodes,
      expanded,
      onToggle,
      onSelect,
      activeMailbox,
      contextMenu,
      unseenOf,
      compact,
      bubbles,
      Icon,
      Pin,
      label,
      flash,
      onFlashEnd,
      results,
    }) {
      const row = (node) => {
        const name = results?.get(node.path) || mailboxLabel(node.name);
        const active = node.path === activeMailbox;
        const count = active && !compact ? 0 : unseenOf(node.path);
        const children = results ? [] : node.children;
        return (
          <TreeItem
            key={node.path}
            id={node.path}
            textValue={name}
            data-path={node.path}
            data-testid={'folder-row'}
            data-depth={node.depth}
            // TreeItem keeps only the props it knows, and aria-current is not one: set it on the row itself.
            render={(dom) => <div {...dom} aria-current={(active && !compact) || undefined} />}
            onContextMenu={contextMenu(node)}
            className={
              'review-folder sidebar-folder-row ' +
              (active ? 'bg-mail-accent/10 text-mail-accent-text' : 'text-mail-text')
            }
            onAction={() =>
              node.noselect ? children.length && onToggle(node.path) : onSelect(node.path)
            }
          >
            <TreeItemContent>
              {({ isExpanded }) => (
                <>
                  {!!children.length && (
                    <Button slot="chevron" data-testid="folder-toggle" data-path={node.path} aria-label={name}>
                      <ChevronRight
                        size={14}
                        style={{ transform: isExpanded ? 'rotate(90deg)' : undefined }}
                      />
                    </Button>
                  )}
                  {compact ? (
                    <span className="relative inline-flex shrink-0" data-testid="folder-rail-icon" aria-current={active || undefined} aria-label={name}>
                      <Icon node={node} size={14} />
                      {count > 0 && (
                        <Text data-testid="folder-unseen" className="sidebar-rail-count">
                          {count > 99 ? '99+' : count}
                        </Text>
                      )}
                    </span>
                  ) : (
                    <>
                      <Icon node={node} size={16} />
                      <Text className="truncate flex-1">{name}</Text>
                      <Pin path={node.path} />
                      {count > 0 && <Text data-testid="folder-unseen" className="text-xs text-mail-text-muted">{count}</Text>}
                    </>
                  )}
                  {active && flash?.path === node.path && (
                    <Text
                      key={flash.n}
                      data-testid="folder-flash"
                      className="folder-flash"
                      aria-hidden
                      onAnimationEnd={onFlashEnd}
                    />
                  )}
                </>
              )}
            </TreeItemContent>
            {children.map(row)}
          </TreeItem>
        );
      };
      if (!nodes.length) return null;
      return (
        <Tree
          aria-label={label}
          className="review-tree"
          data-compact={compact || undefined}
          data-bubbles={bubbles || undefined}
          expandedKeys={expanded}
          onExpandedChange={(keys) => {
            for (const id of new Set([...keys, ...expanded]))
              if (keys.has(id) !== expanded.has(id)) onToggle(id);
          }}
        >
          {nodes.map(row)}
        </Tree>
      );
    };

export const SenderCollection = function SenderCollection({ items, label, virtualizer, handlers, children }) {
      const pa = usePrivateAttr();
      return (
        <GridList aria-label={label} className="review-senders ios-mail" data-compact=""
          {...handlers} aria-rowcount={items.length} style={{ height: virtualizer.getTotalSize() }}>
          {rowWindow(items, virtualizer).map(slot => {
            const { index } = slot;
            const item = items[index];
            const text =
              item.type === 'sender'
                ? pa(item.sender.senderName || item.sender.senderEmail, 'name')
                : item.type === 'topic'
                  ? pa(subjectText(item.topic.originalSubject))
                  : pa(getSenderName(item.email), 'name');
            const key = virtualizer.options.getItemKey(index);
            return (
              <ListItem
                id={key}
                key={key}
                textValue={text}
                data-index={index}
                data-kind={item.type}
                aria-rowindex={index + 1}
                style={{ ...rowPosition(slot), '--row-height': slot.size + 'px' }}
              >
                {children(item, index)}
              </ListItem>
            );
          })}
        </GridList>
      );
    };

// A finger orders with the handle and pointer events (the baseline list): the phone's web view has
// no native drag (iPhone WKWebView lifts a square snapshot on a long press and never drops).
export const ReorderListView = function ReorderListView(props) {
      return globalThis.matchMedia?.('(pointer: coarse)').matches ? <PointerReorder {...props} /> : <DragReorder {...props} />;
    };

const DragReorder = function DragReorder({ accounts, selectedAccountId, onReorder, children, labels, privateKind }) {
      const t = useT(),
        { privateAttr } = useViewEnv();
      const shown = (a) => (privateKind ? privateAttr(a.email, privateKind) : a.email);
      const { dragAndDropHooks } = useDragAndDrop({
        getItems: (keys) =>
          accounts.filter((a) => keys.has(a.id)).map((a) => ({ 'text/plain': shown(a) })),
        onReorder({ keys, target }) {
          if (keys.has(target.key)) return;
          const ids = accounts.map((a) => a.id).filter((id) => !keys.has(id));
          ids.splice(ids.indexOf(target.key) + (target.dropPosition === 'after' ? 1 : 0), 0, ...keys);
          onReorder(ids);
        },
      });
      return (
        <GridList
          aria-label={labels?.list || t('settings.accounts.accounts')}
          key={accounts.length > 1 ? "reorder" : "static"} dragAndDropHooks={accounts.length > 1 ? dragAndDropHooks : undefined}
          className="account-settings-reorder-list review-reorder"
        >
          {accounts.map((account) => (
            <GridListItem
              id={account.id}
              key={account.id}
              textValue={shown(account)}
              data-account-id={account.id}
              className={
                'account-settings-account ' +
                (account.id === selectedAccountId ? 'account-settings-account-selected' : '')
              }
            >
              {accounts.length > 1 && (
                <Button
                  slot="drag"
                  className="account-settings-drag-handle"
                  aria-label={
                    labels?.reorder?.(shown(account)) ||
                    t('settings.accounts.reorderAccount', { email: shown(account) })
                  }
                >
                  <GripVertical size={16} />
                </Button>
              )}
              {children(account)}
            </GridListItem>
          ))}
        </GridList>
      );
    };

export const AttachmentDrop = function AttachmentDrop({ addFiles, children }) {
      return (
        <DropZone
          data-testid="compose-attach-dropzone"
          className="review-drop"
          getDropOperation={(types) =>
            types.has('application/x-mailvault-message') ? 'cancel' : 'copy'
          }
          onDrop={async (e) =>
            addFiles(await Promise.all(e.items.filter((i) => i.kind === 'file').map((i) => i.getFile())))
          }
        >
          {children}
        </DropZone>
      );
    };

export const Timeline = AriaTimeline;
