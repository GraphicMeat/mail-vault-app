import { createElement } from 'react';
// The review build substitutes React Aria at this boundary. Normal builds
// keep the native elements and do not import the preview package.
export const ControlToolbar = 'div';
export const ControlToggle = 'button';
export const SettingsSwitch = null;
export const ReviewPicker = null;
export const LanguagePicker = null;
export const ThreadPicker = null;
export const RowCheckbox = null;
export const EditMessages = null;
export const ReviewMailList = null;
export const ReviewMailSample = null;
export const ReviewCell = null;
export const SearchableChoice = null;
export const FolderCollection = null;
export const SenderCollection = null;
export const AttachmentDrop = null;
export const SearchControls = null;
export const ActionOrder = null;
export const QueryDrop = null;
export const ExplorerCollection = 'div';
export const ExplorerRow = 'div';
export const Timeline = null;
export function ChatList({ children }) { return children; }
export function ChatItem({ onAction, textValue, id, ...props }) {
  return createElement('div', {
    ...props, role: 'button', tabIndex: 0, onClick: onAction,
    onKeyDown(event) {
      if (event.target !== event.currentTarget || !['Enter', ' '].includes(event.key)) return;
      event.preventDefault();
      onAction();
    },
  });
}
export const ReviewItem = null;
export function ReviewRows({ children }) { return children; }
export const NavigationList = 'ul';
export const NavigationItem = 'li';

export const WorkspaceNavigation = 'div';

export const ReviewNotice = null;
export const RecipientCopies = null;
export const FilterSheet = null;
export const useCompactReview = () => false;
export const OperatorSheet = null;
export const PanelSheet = null;
export const GroupCell = null;
